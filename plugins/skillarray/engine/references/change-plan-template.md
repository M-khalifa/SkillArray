# Change plan template

Fill this in before an infrastructure change. A reviewer who has never seen your system should be able to read it and
find the gaps. Write facts, not intentions. If a section does not apply, write "None" and say why.

To review the plan, see "How to review this plan" at the end.

## 1. Summary and reason
- Change in one sentence:
- Why now (incident, expiry date, end of support, capacity, audit):
- What happens if we do not do it, and by when:
- Owner and the person who runs the change (may be the same):

## 2. Scope and blast radius
- Systems, hosts and data touched:
- Explicitly not touched:
- What can break if a step goes wrong:
- Who notices first, and how (alert, user complaint, failed job):
- Worst case, in plain words:

## 3. Preconditions and pre-checks
List each check with the command and the expected output. Do not start Step 1 until all pass.
- Check 1 (command, expected output):
- Backup or snapshot taken, and restore tested on (date):
- Access, credentials and approvals in place:

## 4. Steps
Number the steps "Step 1", "Step 2", and so on. For every step, fill the lines below.

### Step 1: name of the step
- Command or action:
- Expected result:
- Check (how you know it worked):
- Rollback (how you undo this step, and how long it takes):
- Recovery strategy: Reverse, Restore, Reconcile, Fail forward or Irreversible (see below), and the evidence it needs:
- Safe to repeat: can this step run twice (yes or no, and why):
- If it times out: how you find out whether it ran anyway (for example it succeeded on the remote side):

### Step 2: name of the step
- Command or action:
- Expected result:
- Check:
- Rollback:
- Recovery strategy:
- Safe to repeat:
- If it times out:

Copy the block for each further step. If a step cannot be undone, write "No rollback" and name it in section 5.

Recovery strategies. Pick one per step or transition, and name the evidence it needs:
- Reverse: run the opposite action. Evidence: the state before the step is recorded.
- Restore: bring back a saved copy. Evidence: the backup exists and a restore was tested.
- Reconcile: repair the difference by hand or script. Evidence: you can list what changed.
- Fail forward: finish the change and fix the problem on the new side. Evidence: a tested fix and enough time.
- Irreversible: no way back. Evidence: the sign-off in section 5.

Partial failure: say what state the system is in if execution stops halfway after each step, and who can tell.

## 5. Point of no return
- The step after which you cannot go back cleanly (name the step):
- What makes it irreversible (for example a schema change, data written in a new format, a deleted source, an
  overwritten key with no copy):
- What you will have confirmed before you cross it:
- After this point, the only way out is (restore from backup, fix forward):

## 6. Abort triggers and who decides
- Stop and roll back if (measurable conditions: error rate above N, check fails twice, step takes longer than N minutes):
- Who decides to abort (one named person, plus a deputy):
- Who can approve crossing the point of no return:

## 7. Post-checks
- Service checks (command, expected output):
- Data checks (row counts, checksums, last-write time):
- Monitoring and alerts back to normal (which dashboards):
- Observation period before you close the change (how long, what you watch, who closes it):

## 8. Rollback plan (whole change)
- Steps to return to the state before Step 1:
- Total time to roll back:
- What is lost on rollback (writes made since the change began):
- Data written after cutover: is it lost on rollback, and how it is reconciled:
- RPO (most data you can lose) and RTO (longest outage you accept):
- If a rollback step fails: what you do next, and who decides:
- Dependencies that cannot roll back together (and the order you accept):
- How you check the rollback worked:

## 9. Change window and dependencies
- Window (start, end, time zone) and why this window:
- Expected duration, and the latest time to start:
- Latest safe abort time = window end minus (recovery time + validation time + contingency):
- Systems and teams that depend on this one, and what they must do:
- Other changes planned in the same window:

## 10. Communication
- Who is told before, during and after, and through which channel:
- Message sent before the window:
- Where status is posted during the change:
- Message sent on success, on abort:

## How to review this plan
Run `/cross-review` or `/pair-review` with `Profile: Architecture + Document` and this plan as the target. Put the plan
file in the task packet's Scope section. Check that:
- every step has a recovery strategy with its evidence, and no step marked Reverse needs data that is not recorded;
- the plan says what happens if execution stops halfway, if a step is repeated, and if a command times out;
- data written after cutover has an owner and a reconcile method, and RPO and RTO are stated;
- the rollback has its own failure path, and the latest safe abort time fits inside the window;
- there is an observation period and a named person who closes the change.

A dedicated change-plan profile may come later; it does not exist today.

## Example (filled): rotate a TLS certificate on a load balancer

### 1. Summary and reason
Replace the TLS certificate on the public load balancer `lb-web-01`. The current certificate expires in 9 days. If it
expires, browsers show a security error and API clients fail. Owner: platform team.

### 2. Scope and blast radius
Touches only the HTTPS listener on `lb-web-01`. Backends are not touched. If the new certificate is wrong (missing
intermediate, wrong name), all HTTPS clients fail at once. Customers and monitoring probes notice first.

### 3. Preconditions and pre-checks
- New certificate and key issued; `openssl x509 -noout -subject -dates -in new.crt` shows the right names and dates.
- Chain complete: `openssl verify -untrusted chain.pem new.crt` prints `OK`.
- Current listener config exported to `lb-web-01-before.json`.

### 4. Steps
### Step 1: upload the new certificate
- Command or action: upload `new.crt`, key and chain to the load balancer under the name `web-2027`.
- Expected result: certificate listed, not yet attached.
- Check: the listing shows `web-2027` with the new expiry date.
- Rollback: delete `web-2027`. About 1 minute.
- Recovery strategy: Reverse. Evidence: the listing before the upload.
- Safe to repeat: yes, uploading the same name again fails cleanly.
- If it times out: list certificates; if `web-2027` exists, go on.

### Step 2: attach it to the HTTPS listener
- Command or action: set the listener default certificate to `web-2027`.
- Expected result: listener reloads with no dropped connections.
- Check: `openssl s_client -connect lb-web-01:443 -servername www.example.com` shows the new expiry date.
- Rollback: set the default back to the old certificate. About 2 minutes.
- Recovery strategy: Reverse. Evidence: `lb-web-01-before.json` names the old default certificate.
- Safe to repeat: yes, setting the same default twice changes nothing.
- If it times out: run the `s_client` check to see which certificate is served.

Partial failure: if execution stops after Step 1, nothing is served differently; the old certificate is still the default.

### 5. Point of no return
None. The old certificate stays on the load balancer until a separate cleanup ticket, a week later. Nothing is deleted
in this change.

### 6. Abort triggers and who decides
Abort if the check in Step 2 fails once, or the 5xx rate is above 1 percent for 2 minutes. The on-call lead decides.

### 7. Post-checks
- Probe from two outside networks returns 200 with the new certificate.
- Error-rate dashboard is flat for 30 minutes.
- Observation period: 24 hours with the old certificate kept; the on-call lead closes the change.

### 8. Rollback plan (whole change)
Re-attach the old certificate (Step 2 rollback), then delete `web-2027`. Total about 3 minutes. Nothing is lost.
No data is written after cutover, so RPO is zero; RTO is 3 minutes. If the re-attach fails, upload the saved
`lb-web-01-before.json` config. No dependencies need to roll back together.

### 9. Change window and dependencies
Tuesday 10:00 to 10:30 UTC, low traffic. Latest start 10:15. Latest safe abort 10:20 (window end 10:30 minus 3 minutes recovery, 5 minutes validation and 2 minutes spare). API partners pin no certificate (confirmed with the
integration team). No other change in this window.

### 10. Communication
Notice to the status page and the ops channel one day before. Updates in the ops channel at start, after Step 2 and at
the end. On abort, a message to the same channel within 5 minutes.
