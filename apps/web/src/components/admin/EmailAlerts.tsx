import { useMutation, useQuery } from "@tanstack/react-query";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { CheckCircle2, Mail, Send, XCircle } from "lucide-react";
import { authenticatedRequest } from "@/lib/auth";

interface EmailStatus {
  enabled: boolean;
  hasKey: boolean;
  recipients: string[];
  from: string;
  configured: boolean;
}

interface SendResult {
  ok: boolean;
  reason?: string;
}

/** Email alerts: shows whether they are set up and sends a test, explaining any failure. */
export function EmailAlerts() {
  const { data: status, isLoading } = useQuery<EmailStatus>({
    queryKey: ["/api/notify/email"],
    queryFn: () => authenticatedRequest("GET", "/api/notify/email"),
  });

  const test = useMutation<SendResult>({
    mutationFn: async () => {
      try {
        return await authenticatedRequest("POST", "/api/notify/email/test");
      } catch (err: any) {
        return { ok: false, reason: err?.message || "The test email could not be sent." };
      }
    },
  });

  const rows: { label: string; value: string; ok: boolean }[] = status
    ? [
        { label: "RESEND_API_KEY", value: status.hasKey ? "Set" : "Not set", ok: status.hasKey },
        {
          label: "ALERT_EMAIL_TO",
          value: status.recipients.length ? status.recipients.join(", ") : "Not set",
          ok: status.recipients.length > 0,
        },
        { label: "Sender", value: status.from, ok: true },
        { label: "ALERT_EMAIL", value: status.enabled ? "On" : "Off", ok: status.enabled },
      ]
    : [];

  return (
    <Card>
      <CardHeader>
        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0">
            <CardTitle className="flex items-center gap-2">
              <Mail className="h-5 w-5" /> Email alerts
            </CardTitle>
            <CardDescription>
              Emails when an incident starts, grows, goes quiet or is resolved, and when auto-heal does not fix a
              problem. Sent through Resend; set on the server's environment.
            </CardDescription>
          </div>
          {status && (
            <span
              title="Status only: email is set on the server's environment"
              className={`inline-flex shrink-0 cursor-default select-none items-center gap-1.5 whitespace-nowrap rounded-full px-3 py-1 text-xs font-medium ${
                status.configured ? "bg-green-100 text-green-800" : "bg-muted text-muted-foreground"
              }`}
            >
              {status.configured ? <CheckCircle2 className="h-3.5 w-3.5" /> : <XCircle className="h-3.5 w-3.5" />}
              {status.configured ? "Configured" : "Not configured"}
            </span>
          )}
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        {isLoading ? (
          <p className="text-sm text-muted-foreground">Loading…</p>
        ) : (
          <div className="divide-y rounded-md border">
            {rows.map((r) => (
              <div key={r.label} className="flex items-center justify-between gap-4 px-3 py-2 text-sm">
                <span className="font-mono text-xs text-muted-foreground">{r.label}</span>
                <span className={r.ok ? "" : "text-destructive"}>{r.value}</span>
              </div>
            ))}
          </div>
        )}

        {status && !status.configured && (
          <p className="text-sm text-muted-foreground">
            To set up: create an API key at resend.com, then add <code>RESEND_API_KEY</code> and{" "}
            <code>ALERT_EMAIL_TO</code> to the server's environment and restart it. With the default sender, Resend
            only delivers to the address you signed up with.
          </p>
        )}

        <div className="flex items-center gap-3">
          <Button onClick={() => test.mutate()} disabled={test.isPending || isLoading}>
            <Send className="mr-2 h-4 w-4" />
            {test.isPending ? "Sending…" : "Send test email"}
          </Button>
          {status?.configured && (
            <span className="text-xs text-muted-foreground">Sends one sample alert to {status.recipients.join(", ")}</span>
          )}
        </div>

        {test.data &&
          (test.data.ok ? (
            <Alert className="border-green-200 bg-green-50 text-green-900 dark:border-green-900 dark:bg-green-950 dark:text-green-100">
              <CheckCircle2 className="h-4 w-4" />
              <AlertTitle>Test email sent</AlertTitle>
              <AlertDescription>
                Resend accepted it. Check the inbox (and spam) for "[StackLens] Test alert".
              </AlertDescription>
            </Alert>
          ) : (
            <Alert variant="destructive">
              <XCircle className="h-4 w-4" />
              <AlertTitle>Test email not sent</AlertTitle>
              <AlertDescription>{test.data.reason || "Unknown error."}</AlertDescription>
            </Alert>
          ))}
      </CardContent>
    </Card>
  );
}
