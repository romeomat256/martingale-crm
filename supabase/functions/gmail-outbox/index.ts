// Martingale : file d'envoi des devis et factures par la boîte Gmail.
// Le script Google de la boîte (fonction envoyerDocuments) appelle cette fonction chaque minute.
// Sécurité : même clé que messages-ingest (MESSAGES_INGEST_SECRET), en-tête x-crm-secret.
// verify_jwt = false : le script Google n'a pas de jeton Supabase.
//
// POST { action: "claim", mailbox }          -> { ok, items: [{ id, to, subject, body, filename, pdf_base64, signature_text }] }
// Le script colle la signature Gmail de la boîte ; signature_text (celle du CRM) ne sert que si la boîte n'en a pas.
// POST { action: "done", id, ok, error? }    -> { ok }

import { createClient } from "jsr:@supabase/supabase-js@2";

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function sameSecret(given: string | null, expected: string): boolean {
  if (!given || given.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= given.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

Deno.serve(async (req: Request) => {
  const secret = Deno.env.get("MESSAGES_INGEST_SECRET");
  if (!secret) return json(503, { ok: false, error: "not_configured" });
  if (!sameSecret(req.headers.get("x-crm-secret"), secret)) return json(401, { ok: false, error: "secret" });
  if (req.method !== "POST") return json(405, { ok: false });

  let body: Record<string, unknown>;
  try {
    const raw = await req.text();
    if (raw.length > 20000) return json(413, { ok: false });
    body = JSON.parse(raw);
  } catch {
    return json(400, { ok: false, error: "json" });
  }

  const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
    auth: { persistSession: false },
  });

  if (body.action === "claim") {
    const mailbox = String(body.mailbox ?? "").trim().toLowerCase().slice(0, 200);
    if (!/^[^@\s]+@[^@\s]+\.[a-z]{2,}$/.test(mailbox)) return json(400, { ok: false, error: "mailbox" });
    const { data, error } = await sb.rpc("crm_outbox_claim", { p_mailbox: mailbox, p_limit: 3 });
    if (error) {
      console.error("claim", error);
      return json(500, { ok: false, error: "claim" });
    }
    const items = (data || []).map((r: Record<string, unknown>) => ({
      id: r.id, to: r.to_email, subject: r.subject, body: r.body, filename: r.filename, pdf_base64: r.pdf_base64,
      signature_text: r.signature_text ?? "",
    }));
    return json(200, { ok: true, items });
  }

  if (body.action === "done") {
    const id = String(body.id ?? "");
    if (!UUID.test(id)) return json(400, { ok: false, error: "id" });
    const { error } = await sb.rpc("crm_outbox_done", {
      p_id: id, p_ok: body.ok === true, p_error: body.ok === true ? null : String(body.error ?? "").slice(0, 500),
    });
    if (error) {
      console.error("done", error);
      return json(500, { ok: false, error: "done" });
    }
    return json(200, { ok: true });
  }

  return json(400, { ok: false, error: "action" });
});
