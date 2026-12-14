import { createHash } from 'node:crypto'

// This is fixed first-party code, never a template populated with app content.
// The host must inject radiusAppsAdmin only into its admitted management document.
const script = String.raw`
(() => {
  'use strict';
  const api = window.radiusAppsAdmin;
  const content = document.querySelector('#content');
  const status = document.querySelector('#status');
  let page = 'installed';
  let generation = 0;
  let working = false;
  const node = (tag, text, className) => {
    const element = document.createElement(tag);
    if (text !== undefined) element.textContent = String(text);
    if (className) element.className = className;
    return element;
  };
  const json = value => JSON.stringify(value, null, 2);
  const message = value => { status.textContent = value; };
  const section = title => { const element = node('section'); element.append(node('h2', title)); return element; };
  const field = (title, element) => { const label = node('label'); label.append(node('span', title), element); return label; };
  const input = (value = '', type = 'text') => { const element = node('input'); element.type = type; element.value = value; return element; };
  const textarea = value => { const element = node('textarea'); element.value = value; element.rows = 5; element.spellcheck = false; return element; };
  const check = (label, checked = false) => {
    const box = input('', 'checkbox'); box.checked = checked;
    return { box, label: field(label, box) };
  };
  const details = (title, value) => { const element = node('details'); element.append(node('summary', title), node('pre', json(value))); return element; };
  const select = choices => {
    const element = node('select');
    for (const [value, text] of choices) { const option = node('option', text); option.value = value; element.append(option); }
    return element;
  };
  async function task(action) {
    if (working) return;
    working = true;
    try { await action(); }
    catch (error) { message((error.code ? error.code + ': ' : '') + (error.message || String(error))); }
    finally { working = false; }
  }
  function button(title, action) {
    const element = node('button', title); element.type = 'button';
    element.addEventListener('click', () => task(async () => {
      element.disabled = true;
      try { await action(); } finally { element.disabled = false; }
    }));
    return element;
  }
  function object(source) {
    const value = JSON.parse(source);
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Enter a JSON object.');
    return value;
  }
  const call = (operation, args = {}) => api.call(operation, args);
  function permissionReview(container, manifest, currentGrants, allowAgent, commit, label) {
    const area = section('Review permissions');
    area.append(node('p', 'Requirements are requests, not approval. Select only the exact scopes you authorize. Background schedules remain a separate decision.'));
    const boxes = [];
    for (const [id, requirement] of Object.entries(manifest.requires)) {
      const permission = check(id + ' — ' + requirement.capability, currentGrants.includes(id));
      boxes.push([id, permission.box]);
      area.append(permission.label, node('pre', json(requirement.scope)));
    }
    if (!boxes.length) area.append(node('p', 'This app requests no host capabilities.'));
    const agent = check('Allow separately authenticated agents to invoke this app', allowAgent);
    const acknowledgement = check('I reviewed this release and the selected scopes.');
    area.append(agent.label, acknowledgement.label, button(label, async () => {
      if (!acknowledgement.box.checked) throw new Error('Confirm the permission review before continuing.');
      await commit(boxes.filter(([, box]) => box.checked).map(([id]) => id), agent.box.checked);
    }));
    container.append(area);
  }
  async function reviewInstall(target) {
    const requestGeneration = ++generation;
    message('Verifying release bytes and provenance…');
    const reviewed = await call('apps.review', target);
    if (requestGeneration !== generation) return;
    if (!reviewed || !/^[a-f0-9]{64}$/.test(reviewed.digest) || !reviewed.manifest || !reviewed.source) throw new Error('Host did not return a verified release review.');
    if (target.digest && (reviewed.digest !== target.digest || reviewed.source.kind !== 'catalog')) throw new Error('Verified release identity changed.');
    const manifest = reviewed.manifest;
    const area = section(manifest.name);
    area.append(node('p', manifest.description || ''), node('p', manifest.version + ' · ' + manifest.id), details('Verified release identity', { digest: reviewed.digest, source: reviewed.source }), details('Actions, views and schedules', manifest.provides));
    content.replaceChildren(area);
    permissionReview(area, manifest, [], false, async (grants, allowAgentInvocation) => {
      if (requestGeneration !== generation) throw new Error('This review is stale. Review the release again.');
      const installation = target.digest
        ? await call('apps.installFromCatalog', { digest: reviewed.digest, grants, allowAgentInvocation })
        : await call('apps.install', { path: target.path, expectedDigest: reviewed.digest, grants, allowAgentInvocation });
      message('Installed. No instances or schedules were created.');
      await showInstallation(installation.id);
    }, 'Install reviewed release');
    message('Verified by the host. Nothing has been installed or granted yet.');
  }
  async function discover() {
    page = 'discover'; const requestGeneration = ++generation;
    message('Loading configured catalog…');
    const catalog = await call('apps.catalog', {});
    if (requestGeneration !== generation) return;
    const area = section('Discover');
    area.append(node('p', 'Catalog summaries are untrusted discovery data. The host verifies each release before permission review.'));
    for (const release of catalog.releases) {
      const card = node('article');
      card.append(node('h3', release.manifest.name), node('p', release.manifest.description || ''), node('p', release.publisherId + ' · ' + release.version), button('Review ' + release.manifest.name, () => reviewInstall({ digest: release.digest })));
      area.append(card);
    }
    if (!catalog.releases.length) area.append(node('p', 'No catalog releases are configured.'));
    content.replaceChildren(area); message('Catalog loaded. No permissions approved.');
  }
  async function installed() {
    page = 'installed'; const requestGeneration = ++generation;
    const installations = await call('apps.list', {});
    if (requestGeneration !== generation) return;
    const area = section('My Apps');
    for (const installation of installations) {
      const card = node('article');
      card.append(node('h3', installation.name || installation.appId), node('p', installation.enabled ? 'Enabled' : 'Disabled'), button('Manage ' + (installation.name || installation.appId), () => showInstallation(installation.id)));
      area.append(card);
    }
    if (!installations.length) area.append(node('p', 'No apps installed in this profile.'));
    const local = section('Review a local bundle');
    const path = input(); path.placeholder = '/absolute/path/to/app';
    local.append(field('Local bundle directory', path), node('p', 'Review snapshots bytes but grants nothing. Installation is bound to the reviewed digest.'), button('Review local bundle', async () => {
      if (!path.value.trim()) throw new Error('Enter a local bundle path.');
      await reviewInstall({ path: path.value.trim() });
    }));
    const security = section('Security revocations');
    security.append(node('p', 'This manual check contacts the configured catalog and applies only host-authenticated security revocations. Revoked releases may be disabled and their work stopped.'), button('Check security revocations', async () => {
      const result = await call('apps.syncRevocations', {});
      await installed(); content.append(details('Security revocation check result', result)); message('Security check finished. Review the host result below.');
    }));
    content.replaceChildren(area, local, security); message('Showing apps for this fixed host profile.');
  }
  async function showInstallation(installationId) {
    const requestGeneration = ++generation;
    const [description, instances, runs, artifacts, bindings] = await Promise.all([
      call('apps.describe', { installationId }), call('instances.list', { installationId }),
      call('runs.list', { installationId }), call('artifacts.list', { installationId }), call('triggers.list', { installationId })
    ]);
    if (requestGeneration !== generation) return;
    const { manifest, installation } = description;
    const area = section(manifest.name);
    area.append(node('p', manifest.description || ''), details('Installed release and permissions', installation), button('Refresh details', () => showInstallation(installationId)));
    const lifecycle = node('div', undefined, 'row');
    lifecycle.append(button(installation.enabled ? 'Disable app' : 'Enable app', async () => { await call(installation.enabled ? 'apps.disable' : 'apps.enable', { installationId }); await showInstallation(installationId); }));
    const remove = check('Confirm uninstall (retained artifacts are separate)');
    lifecycle.append(remove.label, button('Uninstall app', async () => {
      if (!remove.box.checked) throw new Error('Confirm uninstall first.');
      await call('apps.remove', { installationId }); await installed();
    }));
    area.append(lifecycle);
    permissionReview(area, manifest, installation.grants, installation.allowAgentInvocation, async (grants, allowAgentInvocation) => {
      const latest = await call('apps.describe', { installationId });
      if (requestGeneration !== generation || latest.installation.epoch !== installation.epoch || latest.installation.releaseDigest !== installation.releaseDigest) throw new Error('The installation changed. Refresh and review its permissions again.');
      await call('apps.grants', { installationId, grants, allowAgentInvocation, expectedEpoch: installation.epoch, expectedReleaseDigest: installation.releaseDigest }); await showInstallation(installationId);
    }, 'Save reviewed permissions');
    const updateArea = section('Review a local update');
    const updatePath = input();
    updateArea.append(field('Replacement local bundle directory', updatePath), node('p', 'Updates do not approve new scopes. Review any changed permissions after activation.'), button('Review update', async () => {
      const path = updatePath.value.trim();
      if (!path) throw new Error('Enter a replacement bundle path.');
      const reviewed = await call('apps.review', { path });
      if (!reviewed || !/^[a-f0-9]{64}$/.test(reviewed.digest) || !reviewed.manifest || !reviewed.source) throw new Error('A verified update review is required.');
      const confirm = check('I reviewed this replacement release and its requested scopes.');
      updateArea.append(details('Verified replacement release', reviewed), confirm.label, button('Apply reviewed update', async () => {
        if (!confirm.box.checked || requestGeneration !== generation) throw new Error('Review and confirm the current replacement release first.');
        await call('apps.update', { installationId, path, expectedDigest: reviewed.digest, expectedEpoch: installation.epoch, expectedReleaseDigest: installation.releaseDigest });
        await showInstallation(installationId);
      }));
    }));
    area.append(updateArea);
    const chooser = select([['', manifest.instances.mode === 'none' ? 'No instance required' : 'Choose an app instance'], ...instances.map(instance => [instance.id, (instance.configuration.title || instance.id)])]);
    const instanceArgs = () => {
      if (manifest.instances.mode === 'none') return {};
      if (!chooser.value) throw new Error('Choose an app instance first.');
      return { instanceId: chooser.value };
    };
    area.append(field('Target app instance', chooser));
    if (manifest.instances.mode !== 'none') {
      const instanceArea = section('Instances');
      const configuration = textarea('{}');
      instanceArea.append(details('Configuration schema', manifest.configurationSchema), field('New instance configuration (JSON object)', configuration), button('Create instance', async () => { await call('instances.create', { installationId, configuration: object(configuration.value) }); await showInstallation(installationId); }));
      for (const instance of instances) {
        const confirm = check('Confirm destroy ' + instance.id);
        const card = node('article');
        const updatedConfiguration = textarea(JSON.stringify(instance.configuration, null, 2));
        if (manifest.configurationSchema.properties?.agentHarnessId && Array.isArray(description.generation?.agents)) {
          const agents = description.generation.agents;
          const currentAgent = instance.configuration.agentHarnessId || '';
          const choices = [['', 'Choose your Radius agent'], ...agents.map(agent => [agent.id, agent.label + ' (' + agent.id + ')'])];
          if (currentAgent && !agents.some(agent => agent.id === currentAgent)) choices.push([currentAgent, currentAgent + ' (unavailable)']);
          const agentChooser = select(choices); agentChooser.value = currentAgent;
          agentChooser.addEventListener('change', () => {
            try {
              const next = object(updatedConfiguration.value);
              if (agentChooser.value) next.agentHarnessId = agentChooser.value; else delete next.agentHarnessId;
              updatedConfiguration.value = JSON.stringify(next, null, 2);
            } catch (error) { message(error.message, true); }
          });
          card.append(field('Agent for this instance', agentChooser), node('p', 'Uses the selected agent’s existing native sign-in and model configuration. Registration is not proof of readiness. Review and save below; no agent runs or permissions are granted by selection.'));
        }
        const confirmConfiguration = check('I reviewed configuration for ' + instance.id + '; changing it disables its triggers.');
        card.append(field('Configuration for ' + instance.id, updatedConfiguration), confirmConfiguration.label, button('Save configuration', async () => {
          if (!confirmConfiguration.box.checked) throw new Error('Review the configuration change and trigger policy first.');
          await call('instances.configure', { installationId, instanceId: instance.id, expectedConfigurationRevision: instance.configurationRevision, configuration: object(updatedConfiguration.value) });
          await showInstallation(installationId); message('Configuration saved. Changed configuration disables triggers; explicitly review and re-enable them. Already admitted runs keep their original inputs.');
        }));
        card.append(details(instance.id, instance), confirm.label, button('Destroy instance', async () => {
          if (!confirm.box.checked) throw new Error('Confirm instance destruction first.');
          await call('instances.destroy', { instanceId: instance.id }); await showInstallation(installationId);
        }));
        instanceArea.append(card);
      }
      area.append(instanceArea);
    }
    const actionArea = section('Actions and views');
    for (const [name, view] of Object.entries(manifest.provides.views)) actionArea.append(button('Open ' + view.title, async () => { await call('views.open', { installationId, ...instanceArgs(), view: name }); message('View opened.'); }));
    for (const [name, action] of Object.entries(description.actions || manifest.provides.actions)) {
      const card = node('article'); const args = textarea('{}'); const context = input();
      card.append(node('h3', action.title), node('p', action.description || ''), details('Input/output schemas and requirements', { input: action.inputSchema, output: action.outputSchema, requires: action.requires }), field('Action input (JSON object)', args));
      if (action.contexts.includes('tab')) {
        const tab = input();
        card.append(field('Explicit tab ID to capture', tab), button('Capture this tab', async () => {
          if (!tab.value.trim()) throw new Error('Enter a tab ID; current focus is never used.');
          const captured = await call('contexts.create', { tabId: tab.value.trim() }); context.value = captured.contextHandle; message('Context captured for this management caller.');
        }), field('Captured context handle', context));
      }
      const unavailable = node('p', action.unavailable || '', 'warning'); card.append(unavailable);
      const invoke = button('Run ' + action.title, async () => {
        const run = await call('apps.invoke', { installationId, ...instanceArgs(), action: name, input: object(args.value), idempotencyKey: crypto.randomUUID(), ...(context.value.trim() ? { contextHandle: context.value.trim() } : {}) });
        card.append(details('Admitted run (not completed effects)', run)); message('Run ' + run.id + ' admitted. Inspect its receipt before retrying.');
      });
      invoke.disabled = Boolean(action.unavailable) || !installation.enabled;
      if (action.implementation?.kind === 'agent') {
        let availabilityRequest = 0;
        chooser.addEventListener('change', async () => {
          const request = ++availabilityRequest, instanceId = chooser.value;
          invoke.disabled = true;
          if (!instanceId) { unavailable.textContent = 'Choose an app instance first.'; return; }
          unavailable.textContent = 'Checking the selected instance’s agent…';
          try {
            const current = await call('apps.describe', { installationId, instanceId });
            if (request !== availabilityRequest || requestGeneration !== generation || chooser.value !== instanceId) return;
            const reason = current.actions?.[name]?.unavailable;
            invoke.disabled = reason !== null || !current.installation.enabled;
            unavailable.textContent = reason || '';
          } catch (error) { if (request === availabilityRequest && requestGeneration === generation) unavailable.textContent = error.message; }
        });
      }
      card.append(invoke); actionArea.append(card);
    }
    area.append(actionArea);
    const runArea = section('Runs');
    for (const run of runs) {
      const card = node('article'); card.append(node('h3', run.action + ' · ' + run.status), details(run.id, run));
      card.append(button('Inspect run', async () => { card.append(details('Current receipt', await call('runs.get', { runId: run.id }))); }));
      if (['queued', 'running', 'cancelling'].includes(run.status)) card.append(button('Cancel run', async () => { await call('runs.cancel', { runId: run.id }); await showInstallation(installationId); }));
      runArea.append(card);
    }
    area.append(runArea);
    const artifactArea = section('Saved artifacts');
    for (const artifact of artifacts) { const card = node('article'); card.append(node('h3', artifact.title), node('p', artifact.id), button('Open saved artifact', async () => { await call('artifacts.open', { artifactId: artifact.id }); message('Saved artifact opened; generation was not rerun.'); })); artifactArea.append(card); }
    area.append(artifactArea);
    const schedules = section('Schedules and event triggers');
    const paintSchedules = () => {
      schedules.replaceChildren(node('h2', 'Schedules and event triggers'), node('p', 'Nothing is enabled by installation. Every saved decision targets the selected instance. Radius must remain running.'));
      for (const [trigger, template] of Object.entries(manifest.provides.triggers)) {
        const binding = bindings.find(b => b.trigger === trigger && (b.instanceId || '') === chooser.value);
        const chosen = instances.find(i => i.id === chooser.value);
        const reviewedConfiguration = chosen ? { expectedConfigurationRevision: chosen.configurationRevision } : {};
        if (template.kind === 'event') {
          const enabled = check('Enable ' + trigger, Boolean(binding && binding.enabled));
          const acknowledgement = check('I approve this event trigger and its fixed input for the selected instance.');
          const card = node('article');
          card.append(node('h3', trigger), details('Declared event, filter, action and fixed input', template), node('p', 'Only matching approved scopes are available. The host bounds event chains to four levels and 16 fan-out; enabling does not replay historical events.'), enabled.label, acknowledgement.label, button('Save event trigger decision', async () => {
            if (!acknowledgement.box.checked) throw new Error('Confirm this event trigger decision first.');
            await call('triggers.configure', { installationId, ...instanceArgs(), ...reviewedConfiguration, trigger, enabled: enabled.box.checked });
            await showInstallation(installationId);
          }));
          schedules.append(card); continue;
        }
        const enabled = check('Enable ' + trigger, Boolean(binding && binding.enabled));
        const time = input(binding && binding.localTime || template.suggested && template.suggested.localTime || '', 'time');
        const zone = input(binding && binding.timeZone || chosen && chosen.configuration.timeZone || '');
        const args = textarea(json(binding ? binding.input : template.input));
        const delivery = select([['none', 'Save only (no automatic opening)'], ['background-tab', 'Open generated artifact in a background tab']]);
        delivery.value = binding && binding.delivery || 'none';
        const acknowledgement = check('I approve this schedule, target, timezone and delivery decision.');
        const card = node('article');
        const previewArea = node('div'); let previewed;
        const scheduleInput = () => ({ timeZone: zone.value, localTime: time.value, installationId, ...instanceArgs(), ...reviewedConfiguration, trigger, input: object(args.value) });
        const invalidatePreview = () => { previewed = undefined; acknowledgement.box.checked = false; previewArea.replaceChildren(); };
        time.addEventListener('input', invalidatePreview); zone.addEventListener('input', invalidatePreview); args.addEventListener('input', invalidatePreview);
        delivery.addEventListener('change', () => { acknowledgement.box.checked = false; });
        card.append(node('h3', trigger), details('Declared schedule and default input', template), enabled.label, field('Daily local time', time), field('IANA timezone', zone), field('Schedule action input (JSON object)', args), field('Delivery (separate artifact-open permission required)', delivery), button('Preview next occurrence', async () => {
          const requested = scheduleInput();
          const requestedKey = JSON.stringify(requested);
          const preview = await call('triggers.preview', requested);
          if (requestedKey !== JSON.stringify(scheduleInput())) return;
          previewed = requestedKey; previewArea.replaceChildren(details('Next occurrence (preview only; not enabled)', preview));
        }), previewArea, acknowledgement.label, button('Save schedule decision', async () => {
          if (!acknowledgement.box.checked) throw new Error('Confirm this schedule decision first.');
          const requested = scheduleInput();
          if (enabled.box.checked && previewed !== JSON.stringify(requested)) throw new Error('Preview the next occurrence before enabling this schedule.');
          await call('triggers.configure', { ...requested, enabled: enabled.box.checked, delivery: delivery.value });
          await showInstallation(installationId);
        }));
        schedules.append(card);
      }
    };
    chooser.addEventListener('change', paintSchedules); paintSchedules(); area.append(schedules);
    content.replaceChildren(area); message('Host-verified installed app. Permission changes and schedule enablement require separate decisions.');
  }
  document.querySelector('#discover').addEventListener('click', () => task(discover));
  document.querySelector('#installed').addEventListener('click', () => task(installed));
  document.querySelector('#reload').addEventListener('click', () => task(page === 'discover' ? discover : installed));
  if (!api || typeof api.call !== 'function') { message('Open Apps management through the trusted Radius host. No administrative bridge is available.'); return; }
  task(installed);
})();
`

const styles = `
:root { color-scheme: light dark; --radius-apps-interaction-duration: 80ms; font: 15px/1.5 system-ui, sans-serif; color: light-dark(#222831,#e1e6ed); background: light-dark(#f7f8fa,#14181e); }
* { box-sizing: border-box; } body { margin: 0; } main { max-width: 1040px; margin: auto; padding: 32px 24px 72px; }
header { margin-bottom: 28px; } h1 { margin: 0; font-size: 32px; letter-spacing: -.03em; } h2 { font-size: 21px; } h3 { font-size: 16px; }
nav,.row { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; } section { padding: 14px 0; } article { border: 1px solid light-dark(#d7dce4,#343d49); border-radius: 12px; padding: 16px; margin: 12px 0; }
button,input,select,textarea { font: inherit; color: inherit; border: 1px solid light-dark(#bdc7d3,#586579); border-radius: 7px; padding: 8px 11px; background: light-dark(#fff,#222c38); }
button { cursor: pointer; margin: 6px 8px 6px 0; transition: background-color var(--radius-apps-interaction-duration), border-color var(--radius-apps-interaction-duration); }
button:hover { background: light-dark(#e9eff8,#334259); } button:disabled { opacity: .5; cursor: not-allowed; }
label { display: flex; align-items: center; flex-wrap: wrap; gap: 10px; margin: 12px 0; } label span { min-width: 190px; } input:not([type=checkbox]),textarea { flex: 1; min-width: 180px; } textarea { width: 100%; font-family: ui-monospace,monospace; }
pre { white-space: pre-wrap; overflow-wrap: anywhere; font: 12px/1.5 ui-monospace,monospace; padding: 12px; background: light-dark(#edf0f5,#1d2631); border-radius: 8px; max-height: 360px; overflow: auto; } summary { cursor: pointer; } p { overflow-wrap: anywhere; }
:focus-visible { outline: 3px solid light-dark(#305fbd,#8cafef); outline-offset: 3px; } #status { min-height: 24px; } .warning { color: light-dark(#9b3d07,#ffbd91); }
@media (max-width: 620px) { main { padding: 20px 16px; } label { align-items: stretch; flex-direction: column; } label input[type=checkbox] { align-self: flex-start; } }
@media (prefers-reduced-motion: reduce) { :root { --radius-apps-interaction-duration: 0ms; } }
`
const hash = (value: string) => createHash('sha256').update(value).digest('base64')

export function renderAppsManagementPage(): string {
  const csp = `default-src 'none'; script-src 'sha256-${hash(script)}'; style-src 'sha256-${hash(styles)}'; img-src 'none'; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'`
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta http-equiv="Content-Security-Policy" content="${csp}"><title>Radius Apps</title><style>${styles}</style></head><body><main><header><h1>Radius Apps</h1><p>Discover useful apps. Choose exactly what they may do.</p><p>This trusted page belongs to the host-selected profile; it never follows focused tabs.</p><nav aria-label="Apps navigation"><button id="discover" type="button">Discover</button><button id="installed" type="button">My Apps</button><button id="reload" type="button">Refresh</button></nav></header><p id="status" role="status" aria-live="polite">Loading…</p><div id="content"></div></main><script>${script}</script></body></html>`
}
