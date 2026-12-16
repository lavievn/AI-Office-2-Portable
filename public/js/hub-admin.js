import { authRequest, ensureStepUp } from './hub-session.js';
export function openAdministration({ api, mediaDialog, e, projects }) {
  const dialog = mediaDialog('Owner administration');
  const nav = e('nav', 'admin-nav'),
    status = e('p', 'admin-status'),
    panel = e('section', 'admin-panel');
  status.setAttribute('role', 'status');
  dialog.append(nav, status, panel);
  const action = (label, fn) => {
    const b = e('button', '', label);
    b.type = 'button';
    b.onclick = async () => {
      b.disabled = true;
      status.textContent = '';
      try {
        await fn();
      } catch (error) {
        status.textContent = error.message;
      } finally {
        b.disabled = false;
      }
    };
    return b;
  };
  const post = async (path, data) => {
    await ensureStepUp();
    return api('artifacts/' + path, { method: 'POST', body: JSON.stringify(data) });
  };
  const size = (n) =>
    n < 1024 ? n + ' B' : n < 1048576 ? (n / 1024).toFixed(1) + ' KiB' : (n / 1048576).toFixed(2) + ' MiB';
  let generation = 0;
  function begin() {
    panel.replaceChildren();
    return ++generation;
  }
  async function storage(cursor) {
    const id = begin(),
      data = await api('artifacts/storage');
    const rows = cursor
      ? await api('artifacts?limit=100&before=' + encodeURIComponent(cursor))
      : data.artifacts;
    if (generation !== id) return;
    const meter = e('progress');
    meter.max = data.maxBytes;
    meter.value = data.usedBytes;
    panel.append(
      e(
        'strong',
        '',
        size(data.usedBytes) +
          ' used of ' +
          size(data.maxBytes) +
          ' · ' +
          data.activeUploads +
          ' uploads active',
      ),
      meter,
      e(
        'p',
        '',
        'Protected evidence is excluded. Removing the final reference permanently deletes its local bytes. External files are untouched.',
      ),
    );
    async function finish(planId, confirmation) {
      const result = await post('cleanup/confirm', { planId, confirmation });
      await storage();
      status.textContent =
        'Removed ' + result.deletedMetadata + ' entries. Reclaimed ' + size(result.reclaimedBytes) + '.';
    }
    for (const plan of data.pendingCleanup)
      panel.append(
        action('Resume interrupted cleanup ' + plan.id, async () => {
          if (confirm('Finish the previously confirmed cleanup?')) await finish(plan.id, 'DELETE ' + plan.id);
        }),
      );
    for (const item of data.orphans)
      panel.append(
        action('Reclaim unpublished upload · ' + item.projectId + ' · ' + size(item.size), async () => {
          if (confirm('Remove this unpublished file with no references?')) {
            await post('orphans/' + item.recoveryId + '/recover', {
              confirmation: 'REMOVE ORPHAN ' + item.recoveryId,
            });
            await storage();
          }
        }),
      );
    for (const item of data.stalled)
      panel.append(
        action(
          'Recover incomplete upload · ' + item.projectId + ' · ' + size(item.reservedBytes),
          async () => {
            if (confirm('Discard this incomplete file?')) {
              await post('staged/' + item.id + '/recover', { confirmation: 'REMOVE STAGED ' + item.id });
              await storage();
            }
          },
        ),
      );
    const chosen = new Set(),
      remove = action('Review selected for removal', async () => {
        if (!chosen.size) throw Error('Choose at least one unprotected file.');
        const plan = await post('cleanup/plan', { ids: [...chosen] });
        const names = rows
          .filter((a) => plan.artifactIds.includes(a.id))
          .map((a) => a.projectId + ' / ' + a.name + ' · ' + a.id.slice(0, 8));
        if (!confirm('Permanently remove these entries and unreferenced local bytes?\n' + names.join('\n')))
          return;
        await finish(plan.planId, plan.confirmation);
      });
    panel.append(remove);
    for (const a of rows) {
      const line = e('div', 'storage-row'),
        check = e('input');
      check.type = 'checkbox';
      check.disabled = a.evidence || a.preserved;
      check.setAttribute('aria-label', 'Select ' + a.name);
      check.onchange = () => (check.checked ? chosen.add(a.id) : chosen.delete(a.id));
      line.append(
        check,
        e(
          'span',
          '',
          a.projectId +
            ' / ' +
            a.name +
            ' · ' +
            size(a.size) +
            ' · ' +
            new Date(a.createdAt).toLocaleDateString(),
        ),
      );
      if (a.evidence) line.append(e('strong', '', 'Evidence'));
      else
        line.append(
          action(a.preserved ? 'Release protection' : 'Protect', async () => {
            await post(a.id + '/preserve', { preserved: !a.preserved });
            await storage(cursor);
          }),
        );
      panel.append(line);
    }
    if (rows.length === 100) panel.append(action('Older files', () => storage(rows.at(-1).cursor)));
    if (cursor) panel.append(action('Latest files', () => storage()));
  }
  async function policies() {
    const id = begin(),
      project = e('select'),
      fields = e('div', 'admin-limits');
    for (const p of projects) project.append(new Option(p.name, p.id));
    panel.append(e('strong', '', 'Project storage limits'), project, fields);
    async function load() {
      const selected = project.value;
      if (!selected) return;
      const p = await api('artifacts/policy/' + encodeURIComponent(selected));
      if (generation !== id || project.value !== selected) return;
      fields.replaceChildren();
      const edits = {};
      for (const [key, name] of Object.entries({
        imageBytes: 'Image bytes',
        videoBytes: 'Video bytes',
        audioBytes: 'Audio bytes',
        documentBytes: 'Document bytes',
        totalBytes: 'Project bytes',
        concurrentUploads: 'Concurrent uploads',
        retentionDays: 'Retention in days (manual cleanup only)',
      })) {
        const label = e('label', '', name),
          input = e('input');
        input.type = 'number';
        input.min = '1';
        input.value = p[key] ?? '';
        edits[key] = input;
        label.append(input);
        fields.append(label);
      }
      fields.append(
        action('Apply limits', async () => {
          const policy = Object.fromEntries(
            Object.entries(edits).map(([key, input]) => [
              key,
              input.value === '' ? null : Number(input.value),
            ]),
          );
          if (selected !== project.value || !confirm('Apply these limits to ' + selected + '?')) return;
          await post('policy', { projectId: selected, policy });
          status.textContent = 'Storage limits saved.';
        }),
      );
    }
    project.onchange = () => load().catch((err) => (status.textContent = err.message));
    await load();
  }
  async function security() {
    const id = begin(),
      users = await api('auth/users'),
      audit = await api('auth/audit');
    if (id !== generation) return;
    panel.append(e('strong', '', 'Accounts'));
    for (const u of users)
      panel.append(
        e(
          'div',
          'storage-row',
          u.username + ' · ' + u.role + (u.disabled ? ' · disabled' : '') + (u.mfaEnabled ? ' · MFA' : ''),
        ),
      );
    panel.append(
      action('Set up authenticator', async () => {
        await ensureStepUp();
        const enrollment = await authRequest('totp/enroll', {});
        begin();
        const code = e('input');
        code.type = 'password';
        code.autocomplete = 'one-time-code';
        code.placeholder = '6-digit code';
        const verify = action('Confirm and revoke sessions', async () => {
          // Confirmation revokes this session. Guard against Escape, switching tabs,
          // background 401s and accidental refresh until the Owner acknowledges the codes.
          const close = dialog.querySelector('header button');
          const blockCancel = (event) => event.preventDefault();
          const blockUnload = (event) => {
            event.preventDefault();
            event.returnValue = true;
          };
          dialog.dataset.recovery = 'pending';
          nav.inert = true;
          close.disabled = true;
          dialog.addEventListener('cancel', blockCancel);
          window.addEventListener('beforeunload', blockUnload);
          function unlock() {
            delete dialog.dataset.recovery;
            nav.inert = false;
            close.disabled = false;
            dialog.removeEventListener('cancel', blockCancel);
            window.removeEventListener('beforeunload', blockUnload);
          }
          let r;
          try {
            r = await authRequest('totp/confirm', { code: code.value });
          } catch (error) {
            unlock();
            throw error;
          } finally {
            code.value = '';
          }
          begin();
          dialog.dataset.recovery = 'issued';
          nav.remove();
          close.remove();
          const saved = action('I saved my recovery codes · Sign in again', () => {
            panel.replaceChildren();
            unlock();
            location.replace('/hub-login');
          });
          panel.append(
            e('strong', '', 'Save these one-use recovery codes privately before signing in again.'),
            e('pre', 'recovery-codes', r.recoveryCodes.join('\n')),
            saved,
          );
        });
        panel.append(
          e(
            'p',
            '',
            'Enter this key directly into your authenticator. It expires after five minutes. Do not share it.',
          ),
          e('code', '', enrollment.secret),
          code,
          verify,
        );
      }),
      e('strong', '', 'Recent authentication activity'),
    );
    for (const a of audit.slice(0, 30))
      panel.append(
        e(
          'div',
          'storage-row',
          new Date(a.ts).toLocaleString() + ' · ' + a.action + ' · ' + a.result + ' · ' + a.actor.slice(0, 8),
        ),
      );
  }
  nav.append(
    action('Storage', () => storage()),
    action('Project limits', policies),
    action('Security', security),
  );
  nav.firstChild.click();
}
