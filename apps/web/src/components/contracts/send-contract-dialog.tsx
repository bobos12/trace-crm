"use client";

import * as React from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { CircleAlert, ExternalLink, FileText, FileUp, Search, Send } from "lucide-react";
import { cn } from "cn";
import { Button, buttonVariants } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Skeleton } from "@/components/ui/skeleton";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Field, Spinner } from "@/components/shared/page-parts";
import { ApiError, api, errorMessage } from "@/lib/api";
import { fullName } from "@/lib/format";
import type { Contact, ContractDetail, Page, SignTemplate } from "@/lib/types";

export type ContractPerson = Pick<Contact, "id" | "email" | "first_name" | "last_name" | "company_name">;
type Mode = "template" | "upload";
type Person = { name: string; email: string };

/** Search prospects by name, business or email (used when the dialog opens without a prospect). */
function ProspectPicker({ onPick }: { onPick: (c: ContractPerson) => void }) {
  const [q, setQ] = React.useState("");
  const [debounced, setDebounced] = React.useState("");
  React.useEffect(() => {
    const t = setTimeout(() => setDebounced(q.trim()), 200);
    return () => clearTimeout(t);
  }, [q]);
  const found = useQuery({
    queryKey: ["contract-prospect-search", debounced],
    queryFn: ({ signal }) => api<Page<Contact>>("/api/contacts", { query: { q: debounced, page_size: 8 }, signal }),
    enabled: debounced.length >= 2,
  });
  return (
    <div className="grid gap-2">
      <div className="relative">
        <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
        <Input autoFocus type="search" value={q} onChange={(e) => setQ(e.target.value)} className="pl-8"
          placeholder="Search a prospect by name, business or email…" aria-label="Search prospects" />
      </div>
      {debounced.length >= 2 && (
        <ul className="max-h-64 divide-y overflow-y-auto rounded-xl border">
          {found.isPending ? <li className="p-3"><Skeleton className="h-8" /></li>
            : !found.data?.items.length ? <li className="p-3 text-sm text-muted-foreground">No prospect matches.</li>
              : found.data.items.map((c) => (
                <li key={c.id}>
                  <button type="button" onClick={() => onPick(c)} className="w-full px-3 py-2 text-left hover:bg-muted/60 focus-visible:bg-muted/60 focus-visible:outline-none">
                    <div className="truncate text-sm font-medium">{fullName(c)}</div>
                    <div className="truncate text-xs text-muted-foreground">{[c.company_name, c.email].filter(Boolean).join(" · ")}</div>
                  </button>
                </li>
              ))}
        </ul>
      )}
    </div>
  );
}

function NotConnected({ error }: { error: unknown }) {
  const off = error instanceof ApiError && error.status === 503;
  return (
    <p className="flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm">
      <CircleAlert className="mt-0.5 size-4 shrink-0 text-amber-600" aria-hidden />
      <span>{off ? "TRACE.SIGN isn’t connected to the CRM yet. An administrator can connect it from the Contracts page (Connect TRACE.SIGN)." : errorMessage(error)}</span>
    </p>
  );
}

export function SendContractDialog({ open, onOpenChange, contact, onSent }: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  /** The prospect it goes to; without one, the dialog asks. */
  contact?: ContractPerson | null;
  onSent?: (c: ContractDetail) => void;
}) {
  const qc = useQueryClient();
  const [picked, setPicked] = React.useState<ContractPerson | null>(null);
  const person = contact ?? picked;
  const [mode, setMode] = React.useState<Mode>("template");
  const [templateId, setTemplateId] = React.useState("");
  const [people, setPeople] = React.useState<Record<string, Person>>({});
  const [title, setTitle] = React.useState("");
  const [message, setMessage] = React.useState("");
  const [file, setFile] = React.useState<File | null>(null);
  const [signer, setSigner] = React.useState<Person>({ name: "", email: "" });
  const [draft, setDraft] = React.useState<ContractDetail | null>(null);

  const reset = () => {
    setPicked(null); setMode("template"); setTemplateId(""); setPeople({}); setTitle(""); setMessage("");
    setFile(null); setSigner({ name: "", email: "" }); setDraft(null);
  };
  const close = (o: boolean) => {
    onOpenChange(o);
    if (!o) setTimeout(reset, 250);
  };

  const tpls = useQuery({
    queryKey: ["contract-templates"],
    queryFn: () => api<{ items: SignTemplate[]; sign_url: string }>("/api/contracts/templates"),
    enabled: open,
    retry: false,
    staleTime: 60_000,
  });
  const tpl = tpls.data?.items.find((t) => t.id === templateId);
  const roles = React.useMemo(() => [...(tpl?.roles ?? [])].sort((a, b) => a.order - b.order), [tpl]);

  // the prospect fills the first role (and the upload's signer) until someone types over it
  const prospect: Person = person ? { name: fullName(person), email: person.email } : { name: "", email: "" };
  const roleValue = (key: string, i: number): Person => people[key] ?? (i === 0 ? prospect : { name: "", email: "" });
  const signerValue: Person = signer.name || signer.email ? signer : prospect;

  const done = (c: ContractDetail) => {
    qc.invalidateQueries({ queryKey: ["contracts"] });
    qc.invalidateQueries({ queryKey: ["activity", c.contact_id] });
    onSent?.(c);
  };
  const fromTemplate = useMutation({
    mutationFn: (send: boolean) => api<ContractDetail>("/api/contracts", {
      body: {
        contact_id: person!.id, template_id: templateId, send,
        title: title.trim() || null, message: message.trim() || null,
        signers: roles.map((r, i) => ({ role: r.key, ...roleValue(r.key, i) })).filter((s) => s.name.trim() && s.email.trim()),
      },
    }),
    onSuccess: (c, send) => {
      toast.success(send ? "Contract sent for signature" : "Contract saved as a draft", {
        description: send ? `${c.recipients.map((r) => r.name || r.email).join(", ")} will get an email from TRACE.SIGN.` : "Send it from TRACE.SIGN when it’s ready.",
      });
      done(c);
      close(false);
    },
    onError: (e) => toast.error("Couldn’t create the contract", { description: errorMessage(e) }),
  });
  const upload = useMutation({
    mutationFn: () => {
      const form = new FormData();
      form.set("contact_id", person!.id);
      form.set("title", title.trim() || (file?.name.replace(/\.pdf$/i, "") ?? "Contract"));
      if (message.trim()) form.set("message", message.trim());
      form.set("signer_name", signerValue.name.trim());
      form.set("signer_email", signerValue.email.trim());
      form.set("file", file!);
      return api<ContractDetail>("/api/contracts/upload", { form });
    },
    onSuccess: (c) => {
      done(c);
      setDraft(c);
    },
    onError: (e) => toast.error("Couldn’t upload the contract", { description: errorMessage(e) }),
  });

  const rolesReady = roles.length > 0 && roles.every((r, i) => {
    const v = roleValue(r.key, i);
    return (!v.name.trim() && !v.email.trim()) || (v.name.trim() && /.+@.+\..+/.test(v.email.trim()));
  }) && roles.some((r, i) => roleValue(r.key, i).email.trim());
  const uploadReady = !!file && signerValue.name.trim() && /.+@.+\..+/.test(signerValue.email.trim());
  const busy = fromTemplate.isPending || upload.isPending;

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{draft ? "Draft ready in TRACE.SIGN" : "Send a contract"}</DialogTitle>
          <DialogDescription>
            {draft ? "Place the signature fields on the pages, then send it from TRACE.SIGN. Its status shows up here on its own."
              : person ? <>To <span className="font-medium text-foreground">{fullName(person)}</span>{person.company_name ? ` · ${person.company_name}` : ""}. Signed through TRACE.SIGN; every step shows up in the CRM.</>
                : "Pick the prospect it goes to."}
          </DialogDescription>
        </DialogHeader>

        {draft ? (
          <div className="grid gap-4">
            <div className="flex items-center gap-3 rounded-xl border px-4 py-3">
              <FileText className="size-5 shrink-0 text-signal" aria-hidden />
              <div className="min-w-0 flex-1 truncate text-sm font-medium">{draft.title}</div>
            </div>
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={() => close(false)}>Close</Button>
              {draft.links.edit_in_sign && (
                <a href={draft.links.edit_in_sign} target="_blank" rel="noopener noreferrer" className={cn(buttonVariants())} onClick={() => close(false)}>
                  Place fields in TRACE.SIGN <ExternalLink />
                </a>
              )}
            </div>
          </div>
        ) : !person ? (
          <ProspectPicker onPick={setPicked} />
        ) : (
          <form className="grid gap-4" onSubmit={(e) => {
            e.preventDefault();
            if (mode === "template" && rolesReady) fromTemplate.mutate(true);
            else if (mode === "upload" && uploadReady) upload.mutate();
          }}>
            <div role="tablist" aria-label="How" className="inline-flex justify-self-start rounded-lg border p-0.5">
              {([["template", "From a template", FileText], ["upload", "Upload a PDF", FileUp]] as const).map(([v, label, Icon]) => (
                <button key={v} type="button" role="tab" aria-selected={mode === v} onClick={() => setMode(v)}
                  className={cn("inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-sm text-muted-foreground transition-colors hover:text-foreground",
                    mode === v && "bg-muted font-medium text-foreground")}>
                  <Icon className="size-3.5" aria-hidden /> {label}
                </button>
              ))}
            </div>

            {mode === "template" ? (
              tpls.isError ? <NotConnected error={tpls.error} /> : tpls.isPending ? <Skeleton className="h-24" /> : !tpls.data.items.length ? (
                <p className="rounded-xl border px-4 py-3 text-sm text-muted-foreground">
                  No templates yet. Make one in TRACE.SIGN (Templates → New), or use <button type="button" className="font-medium text-foreground underline" onClick={() => setMode("upload")}>Upload a PDF</button>.
                </p>
              ) : (
                <>
                  <div className="grid gap-2">
                    {tpls.data.items.map((t) => (
                      <button key={t.id} type="button" onClick={() => setTemplateId(t.id)} aria-pressed={t.id === templateId}
                        className={cn("flex items-center gap-3 rounded-xl border px-4 py-3 text-left transition-colors hover:bg-muted/50",
                          t.id === templateId && "border-primary ring-2 ring-primary/30")}>
                        <FileText className="size-5 shrink-0 text-signal" aria-hidden />
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-sm font-medium">{t.name}</div>
                          <div className="truncate text-xs text-muted-foreground">
                            {t.pageCount} page{t.pageCount === 1 ? "" : "s"} · {t.roles.map((r) => r.label).join(", ")}
                          </div>
                        </div>
                      </button>
                    ))}
                  </div>
                  {tpl && (
                    <div className="grid gap-3">
                      {roles.map((r, i) => {
                        const v = roleValue(r.key, i);
                        const set = (k: keyof Person) => (e: React.ChangeEvent<HTMLInputElement>) => setPeople({ ...people, [r.key]: { ...v, [k]: e.target.value } });
                        return (
                          <fieldset key={r.key} className="grid gap-2 sm:grid-cols-2">
                            <legend className="mb-1 text-sm font-medium">{r.label}</legend>
                            <Input aria-label={`${r.label} name`} placeholder="Name" value={v.name} onChange={set("name")} />
                            <Input aria-label={`${r.label} email`} type="email" placeholder="Email" value={v.email} onChange={set("email")} />
                          </fieldset>
                        );
                      })}
                      {roles.length > 1 && <p className="text-xs text-muted-foreground">Leave a role blank to use the person saved in the template.</p>}
                      <Field label="Title (optional)" htmlFor="sc-title"><Input id="sc-title" value={title} placeholder={tpl.name} onChange={(e) => setTitle(e.target.value)} maxLength={200} /></Field>
                      <Field label="Message in the email (optional)" htmlFor="sc-msg"><Textarea id="sc-msg" rows={3} value={message} onChange={(e) => setMessage(e.target.value)} maxLength={2000} /></Field>
                    </div>
                  )}
                </>
              )
            ) : (
              <div className="grid gap-3">
                <Field label="PDF" htmlFor="sc-file" hint="Up to 20 MB. You’ll place the signature fields in TRACE.SIGN next.">
                  <Input id="sc-file" type="file" accept="application/pdf,.pdf" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
                </Field>
                <Field label="Title" htmlFor="sc-utitle"><Input id="sc-utitle" value={title} placeholder={file?.name.replace(/\.pdf$/i, "") || "Contract"} onChange={(e) => setTitle(e.target.value)} maxLength={200} /></Field>
                <fieldset className="grid gap-2 sm:grid-cols-2">
                  <legend className="mb-1 text-sm font-medium">Signer</legend>
                  <Input aria-label="Signer name" placeholder="Name" value={signerValue.name} onChange={(e) => setSigner({ ...signerValue, name: e.target.value })} />
                  <Input aria-label="Signer email" type="email" placeholder="Email" value={signerValue.email} onChange={(e) => setSigner({ ...signerValue, email: e.target.value })} />
                </fieldset>
                <Field label="Message in the email (optional)" htmlFor="sc-umsg"><Textarea id="sc-umsg" rows={3} value={message} onChange={(e) => setMessage(e.target.value)} maxLength={2000} /></Field>
              </div>
            )}

            <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
              {!contact && <Button type="button" variant="ghost" className="mr-auto" onClick={() => setPicked(null)}>Change prospect</Button>}
              <Button type="button" variant="ghost" onClick={() => close(false)}>Cancel</Button>
              {mode === "template" ? (
                <>
                  <Button type="button" variant="outline" disabled={!rolesReady || busy} onClick={() => fromTemplate.mutate(false)}>Save as draft</Button>
                  <Button type="submit" disabled={!rolesReady || busy}>
                    {fromTemplate.isPending ? <Spinner className="text-primary-foreground" /> : <Send />} Send for signature
                  </Button>
                </>
              ) : (
                <Button type="submit" disabled={!uploadReady || busy}>
                  {upload.isPending ? <Spinner className="text-primary-foreground" /> : <FileUp />} Upload and place fields
                </Button>
              )}
            </div>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
