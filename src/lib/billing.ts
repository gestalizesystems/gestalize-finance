// Motor de cobrança (billing engine).
// - Gera faturas (invoices) a partir das assinaturas ativas
// - Avança o próximo vencimento conforme o ciclo
// - Marca faturas vencidas como OVERDUE
//
// Pensado para ser chamado por um cron job diário (ver /api/cron/billing).

import { prisma } from "./prisma";
import { createCharge } from "./asaas";
import { sendEmail, renderInvoiceEmail } from "./email";
import {
  sendWhatsApp,
  renderInvoiceWhatsApp,
  whatsappEnabled,
  whatsappConnected,
} from "./whatsapp";
import { toNumber } from "./utils";
import type { BillingCycle } from "@prisma/client";

export type Channel = "email" | "whatsapp";
const ALL_CHANNELS: Channel[] = ["email", "whatsapp"];

type DeliveryTarget = {
  clientName: string;
  email: string | null;
  phone: string | null;
  description: string;
  amount: unknown;
  dueDate: Date;
  paymentLink: string | null;
};

/**
 * Envia a cobrança pelos canais pedidos e devolve os canais que FALHARAM
 * (para guardar em `pendingChannels` e tentar de novo no próximo cron).
 * Canal sem destino (cliente sem e-mail/telefone) ou não configurado conta
 * como "nada a fazer", não como falha.
 * `waUp === false` = WhatsApp sabidamente desconectado: nem tenta, já marca falha.
 */
async function deliver(
  t: DeliveryTarget,
  channels: readonly string[],
  waUp: boolean | null,
): Promise<Channel[]> {
  const failed: Channel[] = [];
  const data = {
    clientName: t.clientName,
    description: t.description,
    amount: t.amount,
    dueDate: t.dueDate,
    paymentLink: t.paymentLink,
  };

  if (channels.includes("email") && t.email) {
    try {
      const { subject, html } = await renderInvoiceEmail(data);
      await sendEmail({ to: t.email, subject, html });
    } catch (err) {
      console.error(`Falha ao enviar e-mail de cobrança (${t.clientName}):`, err);
      failed.push("email");
    }
  }

  if (channels.includes("whatsapp") && t.phone && whatsappEnabled()) {
    if (waUp === false) {
      console.error(
        `WhatsApp desconectado — cobrança de ${t.clientName} fica pendente de reenvio.`,
      );
      failed.push("whatsapp");
    } else {
      try {
        const message = await renderInvoiceWhatsApp(data);
        await sendWhatsApp({ phone: t.phone, message });
      } catch (err) {
        console.error(`Falha ao enviar WhatsApp de cobrança (${t.clientName}):`, err);
        failed.push("whatsapp");
      }
    }
  }

  return failed;
}

export function advanceDueDate(from: Date, cycle: BillingCycle): Date {
  if (cycle === "YEARLY") {
    return new Date(from.getFullYear() + 1, from.getMonth(), from.getDate());
  }
  return new Date(from.getFullYear(), from.getMonth() + 1, from.getDate());
}

// Ajusta a data para o "dia de vencimento" desejado (1-28).
export function withDueDay(date: Date, dueDay: number): Date {
  const safeDay = Math.min(Math.max(dueDay, 1), 28);
  return new Date(date.getFullYear(), date.getMonth(), safeDay);
}

/**
 * Gera as cobranças das assinaturas cujo próximo vencimento já chegou
 * (dentro de `horizonDays` à frente). Idempotente: não duplica fatura
 * de uma assinatura que já tem cobrança em aberto para o mesmo vencimento.
 */
export async function generateDueInvoices(
  horizonDays = 0,
  waUp: boolean | null = null,
) {
  const horizon = new Date();
  horizon.setDate(horizon.getDate() + horizonDays);

  const subs = await prisma.subscription.findMany({
    where: { status: "ACTIVE", nextDueDate: { lte: horizon } },
    include: { client: true, product: true },
  });

  const created: string[] = [];

  for (const sub of subs) {
    const dueDate = sub.nextDueDate;

    // Já existe fatura desta assinatura para este vencimento?
    const exists = await prisma.invoice.findFirst({
      where: {
        subscriptionId: sub.id,
        dueDate,
        status: { in: ["PENDING", "PAID", "OVERDUE"] },
      },
    });
    if (exists) {
      // Garante que o nextDueDate avance mesmo se já havia fatura.
      await prisma.subscription.update({
        where: { id: sub.id },
        data: { nextDueDate: advanceDueDate(dueDate, sub.cycle) },
      });
      continue;
    }

    const invoice = await prisma.invoice.create({
      data: {
        clientId: sub.clientId,
        subscriptionId: sub.id,
        productId: sub.productId,
        description: `Mensalidade ${sub.product.name}`,
        type: "SUBSCRIPTION",
        amount: sub.amount,
        dueDate,
        status: "PENDING",
      },
    });

    // Gera link de pagamento no gateway (mock por enquanto).
    let paymentLink: string | null = null;
    try {
      const charge = await createCharge({
        customerName: sub.client.name,
        customerEmail: sub.client.email,
        customerDocument: sub.client.document,
        description: `Mensalidade ${sub.product.name} — ${sub.client.name}`,
        amount: toNumber(sub.amount),
        dueDate,
        externalReference: invoice.id,
      });
      paymentLink = charge.paymentLink;
      await prisma.invoice.update({
        where: { id: invoice.id },
        data: { externalId: charge.externalId, paymentLink: charge.paymentLink },
      });
    } catch (err) {
      console.error("Falha ao gerar cobrança no gateway:", err);
    }

    // Envia a cobrança por e-mail e WhatsApp. O que falhar fica em
    // `pendingChannels` e é reenviado por retryPendingNotifications().
    const failed = await deliver(
      {
        clientName: sub.client.name,
        email: sub.client.email,
        phone: sub.client.phone,
        description: `Mensalidade ${sub.product.name}`,
        amount: sub.amount,
        dueDate,
        paymentLink,
      },
      ALL_CHANNELS,
      waUp,
    );
    if (failed.length > 0) {
      await prisma.invoice.update({
        where: { id: invoice.id },
        data: { pendingChannels: failed },
      });
    }

    await prisma.subscription.update({
      where: { id: sub.id },
      data: { nextDueDate: advanceDueDate(dueDate, sub.cycle) },
    });

    created.push(invoice.id);
  }

  return created;
}

/**
 * Envia lembrete (e-mail + WhatsApp) no dia do vencimento das faturas
 * ainda pendentes. Idempotente: marca `dueReminderSentAt` para não
 * reenviar caso o motor seja rodado mais de uma vez no mesmo dia.
 * Canais que falharem ficam em `pendingChannels` para reenvio.
 */
export async function sendDueDateReminders(waUp: boolean | null = null) {
  const startOfDay = new Date();
  startOfDay.setHours(0, 0, 0, 0);
  const endOfDay = new Date(startOfDay);
  endOfDay.setDate(endOfDay.getDate() + 1);

  const invoices = await prisma.invoice.findMany({
    where: {
      status: "PENDING",
      dueDate: { gte: startOfDay, lt: endOfDay },
      dueReminderSentAt: null,
    },
    include: { client: true },
  });

  const notified: string[] = [];

  for (const invoice of invoices) {
    // O lembrete tenta todos os canais, então também cobre qualquer canal que
    // estava pendente da criação da fatura: o que falhar agora é o que sobra.
    const failed = await deliver(
      {
        clientName: invoice.client.name,
        email: invoice.client.email,
        phone: invoice.client.phone,
        description: invoice.description,
        amount: invoice.amount,
        dueDate: invoice.dueDate,
        paymentLink: invoice.paymentLink,
      },
      ALL_CHANNELS,
      waUp,
    );

    await prisma.invoice.update({
      where: { id: invoice.id },
      data: { dueReminderSentAt: new Date(), pendingChannels: failed },
    });

    if (failed.length === 0) notified.push(invoice.id);
  }

  return notified;
}

/**
 * Reenvia as cobranças cujo envio falhou antes (campo `pendingChannels`),
 * só pelos canais que falharam. Faturas que vencem hoje e ainda não tiveram
 * lembrete ficam para sendDueDateReminders(), para não mandar duas mensagens.
 */
export async function retryPendingNotifications(waUp: boolean | null = null) {
  const startOfDay = new Date();
  startOfDay.setHours(0, 0, 0, 0);
  const endOfDay = new Date(startOfDay);
  endOfDay.setDate(endOfDay.getDate() + 1);

  const invoices = await prisma.invoice.findMany({
    where: {
      status: { in: ["PENDING", "OVERDUE"] },
      pendingChannels: { isEmpty: false },
      NOT: {
        status: "PENDING",
        dueDate: { gte: startOfDay, lt: endOfDay },
        dueReminderSentAt: null,
      },
    },
    include: { client: true },
  });

  const resent: string[] = [];
  let stillPending = 0;

  for (const invoice of invoices) {
    const failed = await deliver(
      {
        clientName: invoice.client.name,
        email: invoice.client.email,
        phone: invoice.client.phone,
        description: invoice.description,
        amount: invoice.amount,
        dueDate: invoice.dueDate,
        paymentLink: invoice.paymentLink,
      },
      invoice.pendingChannels,
      waUp,
    );
    await prisma.invoice.update({
      where: { id: invoice.id },
      data: { pendingChannels: failed },
    });
    if (failed.length === 0) resent.push(invoice.id);
    else stillPending++;
  }

  return { resent, stillPending };
}

/** Marca um canal como entregue (ex.: reenvio manual pela tela de cobranças). */
export async function clearPendingChannel(invoiceId: string, channel: Channel) {
  const inv = await prisma.invoice.findUnique({
    where: { id: invoiceId },
    select: { pendingChannels: true },
  });
  if (!inv || !inv.pendingChannels.includes(channel)) return;
  await prisma.invoice.update({
    where: { id: invoiceId },
    data: { pendingChannels: inv.pendingChannels.filter((c) => c !== channel) },
  });
}

/**
 * Roda o motor completo (cron diário e botão "rodar cobrança").
 * Checa a sessão do WhatsApp uma vez: se caiu, nem tenta enviar e deixa
 * tudo marcado para reenvio quando reconectar.
 */
export async function runBillingEngine() {
  const waUp = await whatsappConnected();
  if (waUp === false) {
    console.error(
      "WhatsApp DESCONECTADO na Evolution — reconecte a instância (QR Code). Cobranças ficarão pendentes de reenvio.",
    );
  }

  const retry = await retryPendingNotifications(waUp);
  const created = await generateDueInvoices(3, waUp); // 3 dias de antecedência
  const reminded = await sendDueDateReminders(waUp); // lembrete no dia do vencimento
  const overdue = await markOverdueInvoices();

  return {
    whatsappConnected: waUp,
    pendingNotificationsResent: retry.resent.length,
    pendingNotificationsStillFailing: retry.stillPending,
    invoicesCreated: created.length,
    dueDateRemindersSent: reminded.length,
    invoicesMarkedOverdue: overdue,
  };
}

/** Marca como OVERDUE as faturas PENDING que já passaram do vencimento. */
export async function markOverdueInvoices() {
  const now = new Date();
  const res = await prisma.invoice.updateMany({
    where: { status: "PENDING", dueDate: { lt: now } },
    data: { status: "OVERDUE" },
  });

  // Marca clientes com fatura atrasada como inadimplentes.
  const overdue = await prisma.invoice.findMany({
    where: { status: "OVERDUE" },
    select: { clientId: true },
    distinct: ["clientId"],
  });
  if (overdue.length > 0) {
    await prisma.client.updateMany({
      where: { id: { in: overdue.map((o) => o.clientId) }, status: "ACTIVE" },
      data: { status: "DELINQUENT" },
    });
  }

  return res.count;
}

/** Registra pagamento de uma fatura e atualiza status. */
export async function registerPayment(
  invoiceId: string,
  method: "PIX" | "BOLETO" | "CARD" | "MANUAL" = "MANUAL",
) {
  const invoice = await prisma.invoice.findUnique({ where: { id: invoiceId } });
  if (!invoice) throw new Error("Fatura não encontrada");

  await prisma.payment.create({
    data: { invoiceId, amount: invoice.amount, method, paidAt: new Date() },
  });
  await prisma.invoice.update({
    where: { id: invoiceId },
    data: { status: "PAID", paidAt: new Date() },
  });

  // Se o cliente não tem mais faturas em aberto, volta para ATIVO.
  const stillOpen = await prisma.invoice.count({
    where: { clientId: invoice.clientId, status: { in: ["PENDING", "OVERDUE"] } },
  });
  if (stillOpen === 0) {
    await prisma.client.update({
      where: { id: invoice.clientId },
      data: { status: "ACTIVE" },
    });
  }
}
