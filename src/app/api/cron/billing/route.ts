import { NextResponse } from "next/server";
import {
  generateDueInvoices,
  sendDueDateReminders,
  markOverdueInvoices,
} from "@/lib/billing";

// Nunca pré-renderizar no build: senão o motor de cobrança roda durante o
// `next build` (contra o banco de produção) e a resposta fica congelada.
export const dynamic = "force-dynamic";

// Endpoint para o cron job diário.
// Em produção, proteja com um header secreto (CRON_SECRET) e agende via
// Vercel Cron, GitHub Actions ou cron do servidor.
export async function GET(req: Request) {
  const secret = process.env.CRON_SECRET;
  if (secret) {
    const auth = req.headers.get("authorization");
    if (auth !== `Bearer ${secret}`) {
      return NextResponse.json({ error: "unauthorized" }, { status: 401 });
    }
  }

  const created = await generateDueInvoices(3);
  const reminded = await sendDueDateReminders();
  const overdue = await markOverdueInvoices();

  return NextResponse.json({
    ok: true,
    invoicesCreated: created.length,
    dueDateRemindersSent: reminded.length,
    invoicesMarkedOverdue: overdue,
    ranAt: new Date().toISOString(),
  });
}
