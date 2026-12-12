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
Number the steps "Step 1", "Step 2", and so on. For every step, fill the four lines.

### Step 1: name of the step
- Command or action:
- Expected result:
- Check (how you know it worked):
- Rollback (how you undo this step, and how long it takes):

### Step 2: name of the step
- Command or action:
- Expected result:
- Check:
- Rollback:

Copy the block for each further step. If a step cannot be undone, write "No rollback" and name it in section 5.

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
- Observation period before you call it done:

## 8. Rollback plan (whole change)
- Steps to return to the state before Step 1:
- Total time to roll back:
- What is lost on rollback (writes made since the change began):
- How you check the rollback worked:

## 9. Change window and dependencies
- Window (start, end, time zone) and why this window:
- Expected duration, and the latest time to start:
- Systems and teams that depend on this one, and what they must do:
- Other changes planned in the same window:

## 10. Communication
- Who is told before, during and after, and through which channel:
- Message sent before the window:
- Where status is posted during the change:
- Message sent on success, on abort:

## How to review this plan
Run `/cross-review` or `/pair-review` with `Profile: Architecture + Document` and this plan as the target. Put the plan
file in the task packet's Scope section. A dedicated change-plan profile may come later; it does not exist today.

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

### Step 2: attach it to the HTTPS listener
- Command or action: set the listener default certificate to `web-2027`.
- Expected result: listener reloads with no dropped connections.
- Check: `openssl s_client -connect lb-web-01:443 -servername www.example.com` shows the new expiry date.
- Rollback: set the default back to the old certificate. About 2 minutes.

### 5. Point of no return
None. The old certificate stays on the load balancer until a separate cleanup ticket, a week later. Nothing is deleted
in this change.

### 6. Abort triggers and who decides
Abort if the check in Step 2 fails once, or the 5xx rate is above 1 percent for 2 minutes. The on-call lead decides.

### 7. Post-checks
- Probe from two outside networks returns 200 with the new certificate.
- Error-rate dashboard is flat for 30 minutes.

### 8. Rollback plan (whole change)
Re-attach the old certificate (Step 2 rollback), then delete `web-2027`. Total about 3 minutes. Nothing is lost.

### 9. Change window and dependencies
Tuesday 10:00 to 10:30 UTC, low traffic. Latest start 10:15. API partners pin no certificate (confirmed with the
integration team). No other change in this window.

### 10. Communication
Notice to the status page and the ops channel one day before. Updates in the ops channel at start, after Step 2 and at
the end. On abort, a message to the same channel within 5 minutes.
