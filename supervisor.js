// supervisor.js — the Supervisor role, rounds 2 and 3 (Nov 2026): a named supervisor on a job, accepting for a
// worker, and deciding their crew's hours.
//
// WHAT A SUPERVISOR IS: a cell-number login (worker.js) who, on the jobs an owner names them on, can see the crew,
// record that a worker agreed to the job, and approve or adjust that crew's flagged hours (the same questions the
// owner's Action Items asks, judged by review.js). Never a decline, payroll, pay, payslips or banking: those are
// the owner's. Every supervisor decision is stamped with their name and an owner can see it and undo it until paid.
//
// HOW IT FITS:
//  - The owner picks a supervisor when sending a job (assignments.js calls svSendFieldHtml / svPicked) and can
//    change it later from the job's workers list (svTicketLine). The supervisor's id and name are stored on each
//    assignment (supervisorUid, supervisorName) and copied onto each work session by clock.js.
//  - THE FIRESTORE RULES ARE THE BOUNDARY, not this file: a supervisor can read only assignments (and later
//    sessions) carrying their own id, and may only accept (never decline or edit) for a worker on their own job.
//  - An owner may be the named supervisor too: owners can already do everything, so for them it is just a label.
//
// Every name here starts with sv/SV_ and is unique across the app files.

const SV_COLL = 'assignments';
let svCrew = [];            // supervisor: the assignments on jobs they supervise, live (never their own jobs)
let svCrewReady = false;    // first snapshot has arrived
let svCrewError = '';
let svSessions = [];        // supervisor: the work sessions of the crew on their jobs, live (rules: supervisorUid == me)
let svSessReady = false;
let svSessError = '';

function svIsSupervisor() { return !!(currentProfile && currentProfile.role === 'supervisor' && currentProfile.active === true); }

// ── Owner: choose and change the supervisor of a job ────────────────────────────────────────────
// Active supervisors and owners (an owner can supervise their own crew).
function svSupervisors() {
  const users = typeof rlUsers !== 'undefined' ? rlUsers : [];
  return users
    .filter(u => u && u.uid && u.active === true && (u.role === 'supervisor' || u.role === 'owner'))
    .map(u => ({ uid: u.uid, name: String(u.name || u.email || ''), role: u.role }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

// The supervisor already named on this job (so sending it to more people keeps the same one by default).
function svCurrentUid(ticket) {
  const a = (typeof asgForTicket === 'function' ? asgForTicket(ticket) : []).find(x => x.supervisorUid);
  return a ? a.supervisorUid : '';
}

function svOptionsHtml(selectedUid) {
  return ['<option value="">No supervisor</option>']
    .concat(svSupervisors().map(s => `<option value="${wkEsc(s.uid)}"${s.uid === selectedUid ? ' selected' : ''}>${wkEsc(s.name)} (${s.role})</option>`))
    .join('');
}

// The field shown in the "Send to workers" form; '' when nobody can be a supervisor yet.
function svSendFieldHtml(ticket) {
  if (!svSupervisors().length) return '';
  return `<div class="form-group full"><label>Supervisor <span style="color:var(--text3);font-weight:400;text-transform:none">optional</span></label>
    <select id="f-sv-pick">${svOptionsHtml(svCurrentUid(ticket))}</select>
    <div style="font-size:11px;color:var(--text3);margin-top:6px;line-height:1.5">A supervisor sees who is on this job and can accept it for a worker who agreed by phone. Reviewing hours comes next. They never see pay.</div></div>`;
}

// What the form chose, checked against the live people list, or null for "no supervisor".
function svPicked() {
  const el = document.getElementById('f-sv-pick');
  if (!el || !el.value) return null;
  const s = svSupervisors().find(x => x.uid === el.value);
  return s ? { uid: s.uid, name: s.name } : null;
}

// One line at the top of a job's workers list: who supervises it, with a Change button.
function svTicketLine(ticket) {
  if (!can('jobs') || !ticket) return '';
  const names = [...new Set(asgForTicket(ticket).map(a => a.supervisorName).filter(Boolean))];
  return `<div style="display:flex;justify-content:space-between;align-items:center;gap:10px;padding:8px 0;border-bottom:1px solid var(--border);font-size:12px">
    <span>Supervisor: <strong>${names.length ? names.map(wkEsc).join(', ') : 'none'}</strong></span>
    <button class="action-btn" onclick="svChangeAsk(${rlJs(asgSig(ticket))})">Change</button></div>`;
}

async function svChangeAsk(sig) {
  if (!can('jobs')) return;
  const ticket = asgFindTicket(sig);
  if (!ticket || !asgForTicket(ticket).length) return;
  try { rlUsers = await rlLoadUsers(); }
  catch (err) { alert('Could not load the people list (' + ((err && err.code) || (err && err.message)) + ').'); return; }
  openModal('SUPERVISOR FOR THIS JOB', `<div style="font-size:13px;margin-bottom:12px"><strong>${wkEsc(ticket.task)}</strong></div>
    <div class="form-group full"><label>Supervisor</label><select id="f-sv-change">${svOptionsHtml(svCurrentUid(ticket))}</select>
    <div style="font-size:11px;color:var(--text3);margin-top:6px;line-height:1.5">Applies to everyone who has this job. Hours already clocked stay with the supervisor named when they clocked in.</div></div>
    <div class="form-actions"><button class="topbar-btn" onclick="svChangeSave(${rlJs(sig)})">SAVE</button><button class="topbar-btn secondary" onclick="closeModalDirect()">CANCEL</button></div>`);
}

async function svChangeSave(sig) {
  if (!can('jobs')) return;
  const ticket = asgFindTicket(sig);
  if (!ticket) { alert('That job is no longer on the list.'); return; }
  const el = document.getElementById('f-sv-change');
  const want = el && el.value ? svSupervisors().find(x => x.uid === el.value) : null;
  if (el && el.value && !want) { alert('Choose a supervisor from the list'); return; }
  const del = firebase.firestore.FieldValue.delete();
  const patch = want ? { supervisorUid: want.uid.slice(0, 128), supervisorName: want.name.slice(0, 120) } : { supervisorUid: del, supervisorName: del };
  const todo = asgForTicket(ticket).filter(a => (a.supervisorUid || '') !== (want ? want.uid : ''));
  if (!todo.length) { closeModalDirect(); return; }
  const results = await Promise.allSettled(todo.map(a => db.collection(SV_COLL).doc(a.id).update(patch)));
  const failed = results.filter(r => r.status === 'rejected');
  const idx = store.jobs.indexOf(ticket);
  closeModalDirect();
  if (failed.length) alert(`Changed ${results.length - failed.length} of ${results.length}. The rest did not save (${(failed[0].reason && failed[0].reason.code) || 'unknown error'}): open the list and change it again.`);
  else toast(want ? `Supervisor: ${want.name} ✓` : 'Supervisor removed ✓');
  if (idx !== -1 && typeof showTicketWorkers === 'function') showTicketWorkers(idx);
}

// ── Supervisor: the crew on my jobs ─────────────────────────────────────────────────────────────
function svStartSync() {
  if (!svIsSupervisor()) return;
  const uid = typeof asgOwnUid === 'function' ? asgOwnUid() : '';
  if (!uid) return;
  svCrew = []; svCrewReady = false; svCrewError = '';
  svSessions = []; svSessReady = false; svSessError = '';
  asgUnsubs.push(db.collection(CLK_COLL).where('supervisorUid', '==', uid).onSnapshot({ includeMetadataChanges: false }, qs => {
    svSessions = qs.docs.map(d => Object.assign({ id: d.id }, d.data()));
    svSessReady = true; svSessError = '';
    if (currentPage === 'myjobs' && typeof renderMyJobs === 'function') renderMyJobs();
  }, err => {
    svSessError = (err && err.code) || (err && err.message) || 'unknown error';
    if (typeof asgDiag === 'function') asgDiag(err);
    if (currentPage === 'myjobs' && typeof renderMyJobs === 'function') renderMyJobs();
  }));
  asgUnsubs.push(db.collection(SV_COLL).where('supervisorUid', '==', uid).onSnapshot({ includeMetadataChanges: false }, qs => {
    // Their own jobs (if the owner also named them as the worker) live in the normal list above, not here.
    svCrew = qs.docs.map(d => Object.assign({ id: d.id }, d.data())).filter(a => a.workerUid !== uid);
    svCrewReady = true; svCrewError = '';
    if (currentPage === 'myjobs' && typeof renderMyJobs === 'function') renderMyJobs();
  }, err => {
    svCrewError = (err && err.code) || (err && err.message) || 'unknown error';
    if (typeof asgDiag === 'function') asgDiag(err);
    if (currentPage === 'myjobs' && typeof renderMyJobs === 'function') renderMyJobs();
  }));
}
function svStopSync() { svCrew = []; svCrewReady = false; svCrewError = ''; svSessions = []; svSessReady = false; svSessError = ''; }

function svCrewCardHtml(a) {
  const id = rlJs(a.id);
  const via = a.status === 'accepted' && a.respondedVia === 'supervisor' ? ' · by supervisor' : '';
  const action = a.status === 'assigned'
    ? `<div style="display:flex;gap:10px;margin-top:10px"><button class="topbar-btn" onclick="svAcceptFor(${id})">ACCEPT FOR THEM</button></div>`
    : a.status === 'declined' && a.declineReason
      ? `<div style="font-size:12px;color:var(--text2);margin-top:6px">“${wkEsc(a.declineReason)}”</div>` : '';
  return `<div class="card-item" style="margin-bottom:10px">
    <div style="display:flex;justify-content:space-between;gap:10px;align-items:flex-start">
      <div style="font-size:14px;font-weight:600">${wkEsc(a.workerName)}</div>
      <span style="font-family:var(--fm);font-size:10px;color:${asgStatusColor(a)};white-space:nowrap">${wkEsc(asgStatusText(a))}${via}</span></div>
    <div style="font-size:12px;color:var(--text2);margin-top:4px">${wkEsc(a.jobTask)}${a.projectName ? ` <span style="color:var(--text3)">· ${wkEsc(a.projectName)}</span>` : ''}</div>
    ${a.due ? `<div style="font-family:var(--fm);font-size:11px;color:var(--text3);margin-top:4px">Due ${wkEsc(asgDate(a.due))}</div>` : ''}
    ${action}</div>`;
}

// The "Crew on my jobs" section of My Jobs; '' for everyone except an active supervisor.
function svCrewListHtml() {
  if (!svIsSupervisor()) return '';
  const head = n => `<div style="font-family:var(--fm);font-size:10px;letter-spacing:2px;color:var(--text3);text-transform:uppercase;margin:22px 0 8px">Crew on my jobs${n == null ? '' : ` (${n})`}</div>`;
  if (svCrewError) return head() + `<div style="font-size:13px;color:var(--red);line-height:1.6">The crew list could not be loaded (${wkEsc(svCrewError)}). Check your connection and reopen the app.</div>`;
  if (!svCrewReady) return head() + '<div style="font-size:13px;color:var(--text3)">Loading…</div>';
  if (!svCrew.length) return head(0) + '<div style="font-size:13px;color:var(--text3);line-height:1.6">Nobody is on a job you supervise yet. When an owner names you supervisor on a job, the workers on it appear here.</div>';
  const order = { assigned: 0, accepted: 1, declined: 2 };
  const list = svCrew.slice().sort((a, b) => (order[a.status] - order[b.status]) || String(a.workerName).localeCompare(String(b.workerName)) || String(a.jobTask).localeCompare(String(b.jobTask)));
  return head(list.length) + list.map(svCrewCardHtml).join('');
}

// Record that a worker on THEIR job agreed. The rules allow exactly this write and nothing wider.
async function svAcceptFor(id) {
  const a = svCrew.find(x => x.id === id);
  if (!svIsSupervisor() || !a || a.status !== 'assigned' || a.workerUid === asgOwnUid()) return;
  if (!confirm(`Accept “${a.jobTask}” for ${a.workerName}? Only do this if they agreed with you.`)) return;
  try {
    await db.collection(SV_COLL).doc(id).update({ status: 'accepted', respondedAt: new Date().toISOString(), respondedBy: currentProfile.email, respondedVia: 'supervisor' });
  } catch (err) { alert(asgWriteError(err)); }
}

// ── Supervisor: deciding the crew's hours (round 3) ─────────────────────────────────────────────
// The questions are review.js's own (revNeedsReview / revReasons), asked of the sessions this supervisor can see, so a
// supervisor and an owner always agree on what needs a decision. Overlap checks only see the sessions the supervisor
// can see. The RULES decide what may be written: approve or adjust a closed, unpaid, undecided session of their own
// crew, never their own hours, never a decline, never a running clock.
function svOwnUid() { return typeof asgOwnUid === 'function' ? asgOwnUid() : ''; }
function svCtx() { return { cfg: clkCfg(), nowMs: Date.now(), all: svSessions }; }
function svFind(id) { return svSessions.find(s => s.id === id) || null; }
function svCanDecide(s) {
  return !!(svIsSupervisor() && s && s.status === 'closed' && s.supervisorUid === svOwnUid() && s.workerUid !== svOwnUid()
    && !s.reviewStatus && s.settled !== true);
}
function svNeedsDecision() {
  const ctx = svCtx();
  return svSessions.filter(s => svCanDecide(s) && revNeedsReview(s, ctx)).sort((a, b) => revInterval(a, 0)[0] - revInterval(b, 0)[0]);
}
function svDecidedByMe() {
  const mine = currentProfile && currentProfile.email;
  return svSessions.filter(s => (s.reviewStatus === 'approved' || s.reviewStatus === 'adjusted') && s.reviewedBy === mine)
    .sort((a, b) => String(b.reviewedAt || '').localeCompare(String(a.reviewedAt || ''))).slice(0, 10);
}

function svHoursCardHtml(s, ctx) {
  const id = rlJs(s.id);
  const reasons = revReasons(s, ctx).map(r => `<div style="font-size:12px;color:var(--accent);margin-top:4px">⚠ ${wkEsc(r.text)}</div>`).join('');
  return `<div class="card-item" style="margin-bottom:10px">
    <div style="display:flex;justify-content:space-between;gap:10px"><strong>${wkEsc(s.workerName)}</strong><span style="font-family:var(--fm);font-size:10px;color:var(--text3)">NEEDS A DECISION</span></div>
    <div style="font-size:13px;margin-top:2px">${wkEsc(s.jobTask)}${s.projectName ? ` <span style="color:var(--text3)">· ${wkEsc(s.projectName)}</span>` : ''}</div>
    <div style="font-family:var(--fm);font-size:11px;color:var(--text2);margin-top:4px">${wkEsc(revTimeRange(s))}</div>
    ${reasons}${revPoints(s)}
    <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:12px"><button class="topbar-btn" onclick="svApproveHours(${id})">APPROVE</button> <button class="topbar-btn secondary" onclick="svAdjustAsk(${id})">ADJUST</button></div></div>`;
}
function svDecidedHtml(s) {
  const undo = s.settled === true ? '' : `<button class="action-btn" onclick="svUndoHours(${rlJs(s.id)})">Undo</button>`;
  return `<div style="display:flex;justify-content:space-between;gap:10px;padding:8px 0;border-bottom:1px solid var(--border);font-size:12px">
    <div><div><strong>${wkEsc(s.workerName)}</strong> · ${wkEsc(s.jobTask)}</div><div style="color:var(--text3);margin-top:2px">${wkEsc(revTimeRange(s))}${s.reviewNote ? ` · “${wkEsc(s.reviewNote)}”` : ''}</div></div>
    <div style="text-align:right;white-space:nowrap"><div style="color:var(--green)">${s.reviewStatus === 'adjusted' ? 'Adjusted' : 'Approved'}</div>${undo}</div></div>`;
}

// The "Hours to review" sections of My Jobs; '' for everyone except an active supervisor.
function svHoursHtml() {
  if (!svIsSupervisor()) return '';
  const head = t => `<div style="font-family:var(--fm);font-size:10px;letter-spacing:2px;color:var(--text3);text-transform:uppercase;margin:22px 0 8px">${t}</div>`;
  if (svSessError) return head('Hours to review') + `<div style="font-size:13px;color:var(--red);line-height:1.6">The crew's hours could not be loaded (${wkEsc(svSessError)}). Check your connection and reopen the app.</div>`;
  if (!svSessReady) return head('Hours to review') + '<div style="font-size:13px;color:var(--text3)">Loading…</div>';
  const need = svNeedsDecision(), decided = svDecidedByMe(), ctx = svCtx();
  return head(`Hours to review (${need.length})`)
    + (need.length ? need.map(s => svHoursCardHtml(s, ctx)).join('') : '<div style="font-size:13px;color:var(--text3);line-height:1.6">No hours on your jobs need a decision.</div>')
    + '<div style="font-size:11px;color:var(--text3);line-height:1.6;margin-top:10px">You can approve or correct hours. Hours that should not be paid at all, and any clock still running, are an owner’s decision. An owner can see and undo what you decide until payroll is finalised.</div>'
    + (decided.length ? head('Decided by me') + decided.map(svDecidedHtml).join('') : '');
}
// What My Jobs shows: the crew, then their hours.
function svCrewHtml() { return svCrewListHtml() + svHoursHtml(); }

function svDecision(status, note) {
  const d = { reviewStatus: status, reviewedBy: currentProfile.email, reviewedByName: String(currentProfile.name || ''), reviewedAt: new Date().toISOString() };
  if (note) d.reviewNote = String(note).slice(0, 500);
  return d;
}
async function svApproveHours(id) {
  const s = svFind(id);
  if (!svCanDecide(s)) return;
  try { await db.collection(CLK_COLL).doc(id).update(svDecision('approved', '')); toast('Approved ✓'); }
  catch (err) { alert(revWriteError(err)); }
}
function svAdjustAsk(id) {
  const s = svFind(id);
  if (!svCanDecide(s)) return;
  const [a, b] = revInterval(s, 0);
  openModal('ADJUST THESE HOURS', `<div style="font-size:13px;margin-bottom:10px"><strong>${wkEsc(s.workerName)}</strong> · ${wkEsc(s.jobTask)}<br><span style="color:var(--text3)">${wkEsc(revTimeRange(s))}</span></div>
    <div class="form-grid">
      <div class="form-group"><label>Started</label><input type="datetime-local" id="f-sv-in" value="${wkEsc(revLocalInput(a))}"></div>
      <div class="form-group"><label>Finished</label><input type="datetime-local" id="f-sv-out" value="${wkEsc(revLocalInput(b))}"></div>
      <div class="form-group full"><label>Why? (required)</label><textarea id="f-sv-note" rows="2" maxlength="500"></textarea></div>
    </div>
    <div style="font-size:11px;color:var(--text3);margin-top:6px">The phone's original times stay on record. These corrected times are what is paid, and an owner will see that you changed them.</div>
    <div class="form-actions"><button class="topbar-btn" onclick="svAdjustSave(${rlJs(id)})">SAVE</button><button class="topbar-btn secondary" onclick="closeModalDirect()">BACK</button></div>`);
}
async function svAdjustSave(id) {
  const s = svFind(id);
  if (!svCanDecide(s)) return;
  const v = k => (document.getElementById(k) || {}).value || '';
  const a = new Date(v('f-sv-in')).getTime(), b = new Date(v('f-sv-out')).getTime(), note = v('f-sv-note').trim();
  if (!Number.isFinite(a) || !Number.isFinite(b)) { alert('Set both the start and the finish.'); return; }
  if (b <= a) { alert('The finish must be after the start.'); return; }
  if (b - a > REV_MAX_SPAN_H * REV_H) { alert(`That is longer than ${REV_MAX_SPAN_H} hours. Ask an owner to split it into separate sessions or decline it.`); return; }
  if (note.length < 3) { alert('Please give a reason, in a few words.'); return; }
  const upd = Object.assign(svDecision('adjusted', note), { adjInAt: new Date(a).toISOString(), adjOutAt: new Date(b).toISOString() });
  try { await db.collection(CLK_COLL).doc(id).update(upd); closeModalDirect(); toast('Saved ✓'); }
  catch (err) { alert(revWriteError(err)); }
}
// Take back one's own decision, until the session is paid.
async function svUndoHours(id) {
  const s = svFind(id);
  if (!svIsSupervisor() || !s || s.settled === true || s.reviewedBy !== currentProfile.email || (s.reviewStatus !== 'approved' && s.reviewStatus !== 'adjusted')) return;
  if (!confirm('Take this decision back? The hours will need a decision again.')) return;
  const del = firebase.firestore.FieldValue.delete();
  try {
    await db.collection(CLK_COLL).doc(id).update({ reviewStatus: del, reviewedBy: del, reviewedByName: del, reviewedAt: del, reviewNote: del, adjInAt: del, adjOutAt: del });
    toast('Decision taken back');
  } catch (err) { alert(revWriteError(err)); }
}
