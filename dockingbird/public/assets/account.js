export async function portalRequest(path, body, fetcher = fetch) {
  const post = body !== undefined;
  const response = await fetcher('/api/portal/' + path, {
    method: post ? 'POST' : 'GET',
    credentials: 'same-origin',
    cache: 'no-store',
    headers: post ? { Accept: 'application/json', 'Content-Type': 'application/json' } : { Accept: 'application/json' },
    body: post ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(25000),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) {
    let message = data?.error || 'The service is temporarily unavailable. Please try again.';
    if (response.status === 429) {
      if (data?.code === 'CODE_LOCKED' && typeof data.error === 'string' && data.error) {
        message = data.error;
      } else {
        const seconds = Number(response.headers.get('Retry-After'));
        const minutes = Math.ceil(seconds / 60);
        message = minutes > 0 ? `Too many requests. Try again in ${minutes} minute${minutes === 1 ? '' : 's'}.` : 'Too many requests. Please try again later.';
      }
    }
    throw Object.assign(new Error(message), { status: response.status, code: data?.code });
  }
  return data;
}

export async function accountAccess(request = portalRequest) {
  const config = await request('config');
  if (!config.ready) return { view: 'unavailable', config };
  try {
    const { user } = await request('session');
    return { view: 'account', user, config };
  } catch (error) {
    if (error.status !== 401) throw error;
    return { view: config.auth.emailCode ? 'sign-in' : 'unavailable', config };
  }
}

export function licenseSummary({ license, entitlement, activations }, now = Date.now()) {
  const machines = activations.filter(item => !item.released_at);
  const held = entitlement.computersHeld ?? machines.length;
  const max = entitlement.computersMax ?? license.seats * license.computers_per_seat;
  const expired = Date.parse(license.term_end) <= now;
  const status = expired && license.status === 'active' ? 'expired' : license.status;
  return { machines, held, max, status };
}

function displayDate(value) {
  if (!value || !Number.isFinite(Date.parse(value))) return '';
  return new Date(value).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

function titleCase(value) {
  return value ? value.charAt(0).toUpperCase() + value.slice(1) : 'Unknown';
}

export function claimPresentation(data) {
  if (data.claimBlockCode === 'LICENSE_ORPHANED') {
    return { title: 'Your license record needs review', description: 'Contact support to recover your license.', canClaim: false };
  }
  if (data.claimBlockCode === 'LICENSE_REVOKED') {
    return { title: 'Your license has been revoked', description: 'Contact support for help with this license.', canClaim: false };
  }
  if (data.claimBlockCode === 'ENTITLEMENT_INVALID') {
    return { title: 'Your license assignment needs review', description: 'Contact support to review the terms assigned to your account.', canClaim: false };
  }
  if (data.canClaim !== true || data.claimBlockCode === 'NO_ENTITLEMENT') {
    return { title: 'License unavailable', description: 'Contact support for help with this account.', canClaim: false };
  }
  if (data.claimPlan === 'personal') {
    return { title: 'Get your free personal key', description: 'For your own non-commercial use on up to three computers. Your personal license has no expiration date.', canClaim: true };
  }
  return { title: 'Claim your license', description: 'Your license is assigned. Get your key to activate Dockingbird.', canClaim: true };
}

let turnstileLoad;
function loadTurnstile() {
  if (window.turnstile) return Promise.resolve(window.turnstile);
  if (!turnstileLoad) {
    turnstileLoad = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      function failed() {
        script.remove();
        reject(new Error('Verification could not load.'));
      }
      const timeout = setTimeout(failed, 15000);
      script.onload = () => {
        clearTimeout(timeout);
        if (window.turnstile) resolve(window.turnstile);
        else failed();
      };
      script.onerror = () => {
        clearTimeout(timeout);
        failed();
      };
      script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
      script.async = true;
      document.head.append(script);
    }).catch(error => {
      turnstileLoad = undefined;
      throw error;
    });
  }
  return turnstileLoad;
}

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function feedback(node, text = '', error = false) {
  node.classList.toggle('error', error);
  node.textContent = text;
}

async function copyText(node) {
  try {
    await navigator.clipboard.writeText(node.textContent);
    return true;
  } catch {
    const range = document.createRange();
    range.selectNodeContents(node);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    return false;
  }
}

function renderSteps(list, install) {
  list.replaceChildren();
  for (const step of install.steps) {
    const item = element('li');
    const details = element('details');
    const summary = element('summary', step.title);
    details.append(summary);
    const isInstall = step.id === 'install-cli';
    details.open = isInstall;
    // A command that reads stdin still works after "Copy command" replaces the clipboard.
    const description = isInstall ? 'In Bash or Zsh, run this command, paste your saved key, then press Return.' : step.description;
    details.append(element('p', description));
    const commands = isInstall ? [step.linux] : [step.command, ...(step.alternatives || []).filter(cmd => cmd !== install.commands.status)];
    for (const command of commands) {
      const line = element('div', '', 'command-line');
      const code = element('code', command);
      const copy = element('button', 'Copy command', 'plain');
      const result = element('span', '', 'copy-result');
      result.setAttribute('role', 'status');
      copy.setAttribute('aria-label', commands.length > 1 ? 'Copy ' + command : 'Copy command to ' + step.title.toLowerCase());
      copy.addEventListener('click', async () => {
        result.textContent = await copyText(code) ? 'Copied' : 'Select and copy the command manually.';
      });
      line.append(code, copy, result);
      details.append(line);
    }
    item.append(details);
    list.append(item);
  }
}

export function mountPortal() {
  const id = name => document.getElementById(name);
  let email = '';
  let busy = false;
  let licenseRequestId = 0;
  let config;
  let licenseData;
  let selectedId;
  let rotationId;
  let widgetId;
  let challengeVersion = 0;
  let token = '';

  function syncButtons() {
    id('send-code').disabled = busy || !token;
    id('resend').disabled = busy || !token;
    id('refresh-licenses').disabled = busy;
    id('license-select').disabled = busy;
    id('cancel-rotate').disabled = busy;
    id('confirm-rotate').disabled = busy || !rotationId;
    id('rotate').disabled = busy || !id('reauth').hidden;
  }

  function clearChallenge() {
    ++challengeVersion;
    token = '';
    if (widgetId != null) window.turnstile.remove(widgetId);
    widgetId = undefined;
    id('retry-challenge').hidden = true;
    feedback(id('challenge-feedback'));
    syncButtons();
  }

  async function showChallenge() {
    clearChallenge();
    const version = challengeVersion;
    const resend = !id('code-form').hidden;
    const container = id(resend ? 'resend-challenge' : 'email-challenge');
    const status = id('challenge-feedback');
    const prompt = resend ? 'Complete verification to resend a code.' : 'Complete verification to receive a code.';
    feedback(status, prompt);
    function update(value, message, failed = false) {
      if (version !== challengeVersion) return;
      token = value;
      syncButtons();
      feedback(status, message, failed);
      id('retry-challenge').hidden = !failed;
    }
    try {
      const turnstile = await loadTurnstile();
      if (version !== challengeVersion) return;
      widgetId = turnstile.render(container, {
        sitekey: config.turnstileSiteKey,
        action: 'portal-login',
        size: 'compact',
        theme: 'light',
        'response-field': false,
        callback: value => update(value, ''),
        'expired-callback': () => update('', prompt, true),
        'error-callback': () => update('', 'Verification is unavailable. Please retry.', true),
      });
    } catch {
      update('', 'Verification could not load. Check your connection and retry.', true);
    }
  }

  function resetChallenge() {
    token = '';
    syncButtons();
    if (widgetId != null) {
      try { window.turnstile.reset(widgetId); return; } catch { /* Render a fresh widget below. */ }
    }
    void showChallenge();
  }

  function clearKey() {
    id('key').textContent = '';
    id('reveal').hidden = true;
    feedback(id('copy-feedback'));
  }

  function signedOut() {
    licenseRequestId++;
    clearKey();
    email = '';
    licenseData = undefined;
    selectedId = undefined;
    rotationId = undefined;
    id('account').hidden = true;
    id('identity').hidden = true;
    id('entry').hidden = false;
    id('user-email').textContent = '';
    id('machine-list').replaceChildren();
    id('code-email').textContent = '';
    id('email-form').reset();
    id('code-form').reset();
    id('code-form').hidden = true;
    id('email-form').hidden = !config.auth.emailCode;
    id('unavailable').hidden = config.auth.emailCode;
    id('dashboard').hidden = true;
    id('refresh-licenses').hidden = true;
    id('rotate-confirm').hidden = true;
    id('reauth').hidden = true;
    id('rotate').setAttribute('aria-expanded', 'false');
    for (const name of ['entry-feedback', 'account-feedback', 'machine-feedback', 'security-feedback']) feedback(id(name));
    if (config.auth.emailCode) void showChallenge();
    else clearChallenge();
  }

  function showError(error, target) {
    if (error.status === 401 && !id('account').hidden) {
      signedOut();
      feedback(id('entry-feedback'), 'Your session has expired. Sign in again to manage your license.', true);
      id('email').focus();
      return;
    }
    if (error.code === 'REAUTH_REQUIRED') {
      confirmRotation(false);
      id('reauth').hidden = false;
      id('reauth').focus();
    }
    const message = error.status ? error.message : 'Couldn’t reach the portal. Check your connection and try again.';
    feedback(target, message, true);
    if (error.status === 401 && !id('code-form').hidden) {
      id('code').focus();
      id('code').select();
    }
    target.scrollIntoView({ block: 'nearest' });
  }

  async function perform(button, target, action) {
    if (busy) return;
    busy = true;
    syncButtons();
    button.disabled = true;
    feedback(target);
    try {
      await action();
    } catch (error) {
      showError(error, target);
    } finally {
      busy = false;
      button.disabled = false;
      syncButtons();
    }
  }

  function onAction(name, target, action) {
    const button = id(name);
    button.addEventListener('click', () => perform(button, id(target), action));
  }

  function renderMachines(licenseId, { machines, held, max, status }) {
    const list = id('machine-list');
    list.replaceChildren();
    id('computer-note').textContent = status !== 'active'
      ? (machines.length ? 'Computers linked to this license.' : 'No computers linked.')
      : !machines.length
      ? 'No computers linked yet. Activate Dockingbird on your first computer using the quickstart.'
      : held >= max ? 'All slots are in use. Unlink a computer to make room for another.' : 'Unlink a computer to free its slot.';
    for (const [index, machine] of machines.entries()) {
      const item = element('li');
      const row = element('div', '', 'machine-row');
      const info = element('div');
      const label = machine.label || 'Unnamed computer';
      info.append(element('strong', label));
      const linked = displayDate(machine.activated_at) || displayDate(machine.created_at);
      const seen = displayDate(machine.last_seen_at);
      if (linked) info.append(element('small', 'Linked ' + linked));
      if (seen) info.append(element('small', 'Last seen ' + seen));
      row.append(info);
      item.append(row);
      if (status === 'active') {
        const unlink = element('button', 'Unlink', 'button');
        const confirm = element('div', '', 'confirmation');
        confirm.id = 'unlink-confirm-' + index;
        confirm.hidden = true;
        unlink.setAttribute('aria-label', 'Unlink ' + label);
        unlink.setAttribute('aria-controls', confirm.id);
        unlink.setAttribute('aria-expanded', 'false');
        const cancel = element('button', 'Cancel', 'button');
        const release = element('button', 'Confirm unlink', 'button primary');
        const actions = element('div', '', 'actions');
        actions.append(cancel, release);
        confirm.append(element('p', `Unlink ${label}? You’ll need to activate it again to use Dockingbird there.`), actions);
        function toggle(open) {
          confirm.hidden = !open;
          unlink.setAttribute('aria-expanded', String(open));
          (open ? cancel : unlink).focus();
        }
        unlink.addEventListener('click', () => toggle(confirm.hidden));
        cancel.addEventListener('click', () => toggle(false));
        release.addEventListener('click', () => perform(release, id('machine-feedback'), async () => {
          await portalRequest('license/activations/release', { licenseId, activation_id: machine.activation_id });
          if (await loadLicense()) {
            feedback(id('machine-feedback'), label + ' has been unlinked.');
            id('computers-heading').focus();
          }
        }));
        row.append(unlink);
        item.append(confirm);
      }
      list.append(item);
    }
  }

  function renderSelection() {
    const license = licenseData.licenses.find(item => item.license_id === selectedId);
    id('claim-panel').hidden = Boolean(license);
    id('overview').hidden = !license;
    id('computers').hidden = !license;
    id('security').hidden = true;
    id('rotate-confirm').hidden = true;
    id('rotate').setAttribute('aria-expanded', 'false');
    id('reauth').hidden = true;
    rotationId = undefined;
    feedback(id('security-feedback'));
    feedback(id('machine-feedback'));
    if (license) {
      const summary = licenseSummary({ license, entitlement: license.entitlement, activations: license.activations });
      id('security').hidden = summary.status !== 'active';
      id('plan').textContent = titleCase(license.plan);
      id('license-status').textContent = titleCase(summary.status);
      id('license-status').dataset.status = summary.status;
      id('slots').textContent = `${summary.held} of ${summary.max} computers`;
      const end = displayDate(license.term_end);
      const termLabel = Date.parse(license.term_end) <= Date.now() ? 'Term ended ' : 'Term ends ';
      id('term').textContent = end ? termLabel + end : license.plan === 'personal' ? 'Free for personal, non-commercial use. No expiration date.' : '';
      const notes = {
        revoked: 'Your license has been revoked. Contact support for help.',
        suspended: 'Your license is suspended. Contact support to restore access.',
        expired: 'Your license term has ended. Contact support about renewal.',
      };
      id('license-notice').textContent = notes[summary.status] || '';
      id('license-notice').hidden = !notes[summary.status];
      renderMachines(license.license_id, summary);
      id('quickstart').hidden = false;
    } else {
      const offer = claimPresentation(licenseData);
      id('claim-title').textContent = offer.title;
      id('claim-description').textContent = offer.description;
      id('claim').hidden = !offer.canClaim;
      id('unassigned').hidden = offer.canClaim;
      id('quickstart').hidden = !offer.canClaim;
    }
    syncButtons();
  }

  function renderLicense(data) {
    licenseData = data;
    if (!data.licenses.some(item => item.license_id === selectedId)) selectedId = data.licenses[0]?.license_id;
    const select = id('license-select');
    select.replaceChildren();
    for (const license of data.licenses) {
      const option = element('option', `${titleCase(license.plan)} · ${titleCase(license.status)} · ${license.license_id}`);
      option.value = license.license_id;
      select.append(option);
    }
    select.value = selectedId || '';
    id('license-picker').hidden = data.licenses.length < 2;
    renderSteps(id('steps'), data.install);
    renderSelection();
    id('dashboard').hidden = false;
    id('refresh-licenses').hidden = false;
    id('load-license').hidden = true;
  }

  async function loadLicense({ refresh = false } = {}) {
    const requestId = ++licenseRequestId;
    try {
      const data = await portalRequest(refresh ? 'license?refresh=1' : 'license');
      if (requestId !== licenseRequestId) return null;
      renderLicense(data);
      return data;
    } catch (error) {
      if (requestId !== licenseRequestId) return null;
      if (!refresh || !licenseData) {
        id('dashboard').hidden = true;
        id('refresh-licenses').hidden = true;
        id('load-license').hidden = false;
        id('load-message').textContent = '';
        id('retry-license').hidden = false;
      }
      showError(error, id('account-feedback'));
      return null;
    }
  }

  async function enterAccount(user, focusTitle) {
    clearChallenge();
    id('code-form').reset();
    id('entry').hidden = true;
    id('account').hidden = false;
    id('identity').hidden = false;
    id('user-email').textContent = user.email;
    id('refresh-licenses').hidden = true;
    id('load-license').hidden = false;
    id('load-message').textContent = 'Loading your license…';
    id('retry-license').hidden = true;
    if (focusTitle) id('account-title').focus();
    await loadLicense();
  }

  async function start() {
    id('loading').hidden = false;
    id('retry-entry').hidden = true;
    try {
      const access = await accountAccess();
      config = access.config;
      if (access.view === 'account') await enterAccount(access.user, false);
      else if (access.view === 'sign-in') signedOut();
      else id('unavailable').hidden = false;
    } catch (error) {
      showError(error, id('entry-feedback'));
      id('retry-entry').hidden = false;
    } finally {
      id('loading').hidden = true;
    }
  }

  function reveal(result) {
    feedback(id('copy-feedback'));
    const deliveryNote = id('delivery-note');
    if (result.keyEmailSent === true) feedback(deliveryNote, 'We sent your key to your verified email address.');
    else if (result.keyEmailSent === false) feedback(deliveryNote, 'Email delivery could not be confirmed. Copy your key below.', true);
    else feedback(deliveryNote);
    id('key').textContent = result.key;
    id('recording-note').hidden = result.recorded !== false;
    id('dashboard').hidden = true;
    id('refresh-licenses').hidden = true;
    id('load-license').hidden = true;
    id('reveal').hidden = false;
    id('key-heading').focus();
    id('reveal').scrollIntoView({ block: 'nearest' });
  }

  async function requestCode(address) {
    if (!token) return;
    const resultToken = token;
    token = '';
    syncButtons();
    let result;
    try {
      result = await portalRequest('auth/request-code', { email: address, token: resultToken });
    } catch (error) {
      resetChallenge();
      throw error;
    }
    const resend = !id('code-form').hidden;
    email = result.destination || address;
    id('code-email').textContent = email;
    id('email-form').hidden = true;
    id('code-form').reset();
    id('code-form').hidden = false;
    id('code').focus();
    if (resend) resetChallenge();
    else void showChallenge();
  }

  id('email-form').addEventListener('submit', event => {
    event.preventDefault();
    perform(event.submitter || id('email-form').querySelector('button'), id('entry-feedback'), () => requestCode(id('email').value.trim()));
  });
  id('code-form').addEventListener('submit', event => {
    event.preventDefault();
    perform(event.submitter || id('code-form').querySelector('button'), id('entry-feedback'), async () => {
      const { user } = await portalRequest('auth/verify', { email, code: id('code').value });
      await enterAccount(user, true);
    });
  });
  onAction('resend', 'entry-feedback', async () => {
    await requestCode(email);
    feedback(id('entry-feedback'), 'A new sign-in code is on its way.');
  });
  onAction('back', 'entry-feedback', () => {
    id('code-form').reset();
    id('code-form').hidden = true;
    id('email-form').hidden = false;
    id('email').focus();
    void showChallenge();
  });
  onAction('retry-challenge', 'challenge-feedback', showChallenge);
  onAction('retry-entry', 'entry-feedback', start);
  onAction('retry-license', 'account-feedback', () => loadLicense());
  onAction('refresh-licenses', 'account-feedback', async () => {
    const data = await loadLicense({ refresh: true });
    if (!data) return;
    if (data.refreshed === true) {
      feedback(id('account-feedback'), 'Licenses refreshed.');
    } else if (data.refreshed === false) {
      const retry = Number.isInteger(data.retryAfterSeconds) && data.retryAfterSeconds > 0
        ? data.retryAfterSeconds
        : null;
      feedback(
        id('account-feedback'),
        retry ? `Already checked recently. Try again in ${retry}s.` : 'Showing cached license status.',
      );
    } else {
      feedback(id('account-feedback'), 'Showing cached license status.');
    }
  });
  onAction('claim', 'account-feedback', async () => {
    let result;
    try {
      result = await portalRequest('license/claim', { emailKey: true });
    } catch (error) {
      if (!['NO_ENTITLEMENT', 'LICENSE_REVOKED', 'LICENSE_ORPHANED', 'ENTITLEMENT_INVALID'].includes(error.code)) throw error;
      licenseData = { ...licenseData, canClaim: false, claimBlockCode: error.code };
      renderSelection();
      id('account-title').focus();
      return;
    }
    // A failed refresh must never discard the only copy of a freshly minted key.
    selectedId = result.licenseId;
    if (result.key) {
      reveal(result);
      return;
    }
    if (result.alreadyIssued) feedback(id('account-feedback'), 'A key has already been issued. Rotate it if you need a new one.');
    await loadLicense();
  });
  id('copy-key').addEventListener('click', async () => {
    feedback(id('copy-feedback'), await copyText(id('key')) ? 'Key copied.' : 'Select and copy the key manually.');
  });
  onAction('saved', 'account-feedback', async () => {
    clearKey();
    id('account-title').focus();
    id('load-license').hidden = false;
    id('load-message').textContent = 'Loading your license…';
    id('retry-license').hidden = true;
    await loadLicense();
  });
  id('license-select').addEventListener('change', event => {
    selectedId = event.target.value;
    renderSelection();
  });

  function confirmRotation(open) {
    rotationId = open ? crypto.randomUUID() : undefined;
    id('rotate-confirm').hidden = !open;
    id('rotate').setAttribute('aria-expanded', String(open));
    syncButtons();
    (open ? id('cancel-rotate') : id('rotate')).focus();
  }
  id('rotate').addEventListener('click', () => confirmRotation(id('rotate-confirm').hidden));
  id('cancel-rotate').addEventListener('click', () => confirmRotation(false));
  onAction('confirm-rotate', 'security-feedback', async () => {
    if (!rotationId) return;
    const requestId = rotationId;
    confirmRotation(false);
    try {
      const result = await portalRequest('license/rekey', { licenseId: selectedId, requestId, release_activations: false, emailKey: true });
      if (typeof result.key === 'string' && result.key) {
        reveal(result);
        return;
      }
    } catch (error) {
      // A client rejection is definitive. A transport failure can follow a completed rotation.
      if (error.status >= 400 && error.status < 500 && error.status !== 408) throw error;
    }
    const notice = id('security-feedback');
    feedback(notice, 'Your key may already have rotated. If you need a new key, choose Rotate key and confirm another rotation. It will replace the current key immediately.', true);
    notice.focus();
  });
  async function logout(reauth = false) {
    const previousEmail = id('user-email').textContent;
    let message = 'You’re signed out.';
    let revocationFailed = false;
    try {
      await portalRequest('auth/logout', {});
    } catch (error) {
      // A failed database revocation may still clear the browser cookie.
      const session = await portalRequest('session').catch(check => {
        if (check.status === 401) return null;
        throw error;
      });
      if (session) throw error;
      message = 'You’re signed out on this browser. We couldn’t confirm that your session was closed on the server.';
      revocationFailed = true;
    }
    signedOut();
    if (reauth && config.auth.emailCode) {
      id('email').value = previousEmail;
      feedback(id('entry-feedback'), 'Sign in again to rotate your license key.');
    } else feedback(id('entry-feedback'), message, revocationFailed);
    id('email').focus();
  }
  onAction('logout', 'account-feedback', () => logout());
  onAction('reauth', 'security-feedback', () => logout(true));
  window.addEventListener('pagehide', clearKey);
  window.addEventListener('pageshow', event => { if (event.persisted) location.reload(); });
  return start();
}

if (typeof document !== 'undefined') mountPortal();
