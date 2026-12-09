// src/components/delete-account.tsx
//
// Permanent account deletion, required by App Store guideline 5.1.1(v).
//
// Apple's requirements, and how each is met:
//   • Deletion must be initiable in the app      -> this button
//   • Deactivation alone is not enough            -> the account is destroyed
//   • A confirmation step is allowed              -> the customer types DELETE
//   • Customers must not be sent to email/phone   -> no support contact needed
//
// Mount it at the bottom of the Settings page:
//   import { DeleteAccount } from "@/components/delete-account";
//   <DeleteAccount />

import { useState } from "react";
import { AlertTriangle, Loader2, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { supabase } from "@/lib/supabase";
import { useAuth } from "@/lib/auth-context";

const CONFIRM_WORD = "DELETE";

export function DeleteAccount() {
  const { user, signOut } = useAuth();
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState("");
  const [working, setWorking] = useState(false);

  const canDelete = typed.trim().toUpperCase() === CONFIRM_WORD && !working;

  async function handleDelete() {
    if (!canDelete) return;
    setWorking(true);

    try {
      const { data, error } = await supabase.functions.invoke("delete-account", {
        body: { confirm: CONFIRM_WORD },
      });

      if (error) throw error;

      if (data?.error) {
        // The function reports partial failures honestly — show its wording,
        // which tells the customer exactly what did and didn't happen.
        toast.error(data.error);
        setWorking(false);
        return;
      }

      // Signing out locally is the last step: the account is already gone
      // server-side, so the session is dead anyway.
      toast.success("Your account has been deleted.");
      try { window.localStorage.clear(); } catch { /* private browsing */ }
      await signOut();
      window.location.href = "/";
    } catch (e) {
      console.error("[delete-account] failed:", e);
      toast.error(
        "We couldn't delete your account just now. Please try again in a moment.",
      );
      setWorking(false);
    }
  }

  return (
    <div className="rounded-xl border border-destructive/30 bg-destructive/5 p-5">
      <div className="flex items-start gap-3">
        <div className="grid h-9 w-9 shrink-0 place-items-center rounded-lg bg-destructive/10 text-destructive">
          <AlertTriangle className="h-4 w-4" />
        </div>
        <div className="min-w-0 flex-1">
          <h3 className="text-sm font-semibold">Delete account</h3>
          <p className="mt-1 text-sm text-muted-foreground">
            Permanently deletes your account and everything in it — your Brand Kit,
            every post you've generated, and your subscription. This cannot be undone.
          </p>

          <Button
            variant="destructive"
            size="sm"
            className="mt-4 gap-2"
            onClick={() => { setTyped(""); setOpen(true); }}
          >
            <Trash2 className="h-3.5 w-3.5" />
            Delete my account
          </Button>
        </div>
      </div>

      <Dialog open={open} onOpenChange={(o) => { if (!working) setOpen(o); }}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <AlertTriangle className="h-5 w-5 text-destructive" />
              Delete your account?
            </DialogTitle>
            <DialogDescription asChild>
              <div className="space-y-3 pt-1 text-sm">
                <p>
                  This permanently deletes the account for{" "}
                  <span className="font-medium text-foreground">{user?.email}</span>.
                </p>
                <ul className="space-y-1 text-muted-foreground">
                  <li>• Your Brand Kit, logo and clinic details</li>
                  <li>• Every post, carousel, story and script you've generated</li>
                  <li>• Your subscription and remaining allowance</li>
                </ul>
                <p className="font-medium text-foreground">
                  There is no undo, and we cannot restore any of it afterwards.
                </p>
                <p className="text-muted-foreground">
                  If you have a paid plan, deleting your account ends it immediately.
                  No refund is issued for the remainder of the period.
                </p>
              </div>
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-2">
            <label htmlFor="confirm-delete" className="text-sm">
              Type <span className="font-mono font-semibold">{CONFIRM_WORD}</span> to confirm
            </label>
            <Input
              id="confirm-delete"
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              placeholder={CONFIRM_WORD}
              autoComplete="off"
              disabled={working}
            />
          </div>

          <DialogFooter className="gap-2 sm:justify-end">
            <Button
              variant="outline"
              onClick={() => setOpen(false)}
              disabled={working}
            >
              Keep my account
            </Button>
            <Button
              variant="destructive"
              onClick={handleDelete}
              disabled={!canDelete}
              className="gap-2"
            >
              {working ? <Loader2 className="h-4 w-4 animate-spin" /> : <Trash2 className="h-4 w-4" />}
              {working ? "Deleting…" : "Delete permanently"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
