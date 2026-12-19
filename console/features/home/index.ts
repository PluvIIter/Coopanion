/**
 * 「开始」: the app's home page. Everything the first minutes need on one page, top to bottom in
 * the order it is needed: the model service and its key, then the pet, then the console's color
 * scheme (features/schemes). The model card is one view:
 * the service in use on the first row (with 「测试连接」), every other one on the second (in the order
 * for the console's language; outside Chinese the services that take mainland China accounts only
 * behind a More button); the picked one's model and key boxes are below, and 「保存并开始」 saves the
 * key to that service's own endpoint on the platform for the language unless switched, tests it,
 * makes the endpoint active and resumes the run. ChatGPT is signed in instead: its pick hides the model
 * and key boxes, and the button opens the sign-in in the system browser (features/chatgpt), then
 * connects the plan the same way. The link to other model services asks, in the
 * normal mode, before it switches to the advanced mode, where the model pages are. 「我的桌宠」 says
 * whether the pet is on the desktop, shows it live (the pet page in a tab, which draws its own wall,
 * floor and night/day button), and under it hides it, shows it and opens the dressing page. Voice
 * input and computer use have their own pages (features/voice, features/cua); 「使用向导」 at the top
 * has Coo run its introduction again on the desktop (the app's Core holds it; this window steps aside
 * for it). Saving and testing the key lives in model.ts. Every control calls an endpoint the rest of
 * the console already uses. Styles are in home.css, which scripts/stage.ts adds to the console stylesheet.
 */

import { actionProblem } from '../../base/ui/problem.ts';
import { invokePanel } from '../../base/api.ts';
import { LANGUAGE } from '../../base/language.ts';
import type { Page, PageContext } from '../../base/page.ts';
import { intro } from '../intro.ts';
import { motionLevel } from '../../base/motion.ts';
import { revealWhenPainted } from '../frame-reveal.ts';
import { schemesCard } from '../schemes/index.ts';
import { CHATGPT_TEXT, openInBrowser } from '../chatgpt/index.ts';
import { signInReason } from 'cortico-provider-coo/src/strings.ts';
import { readMode, requestMode } from '../mode.ts';
import {
  connectChatGPT, connectionVendor, connectVendor, consoleCall, defaultRegion, localized, readStatus, readVendorEndpoint, regionsOf, siteOf, testEndpoint, VENDOR_ICONS, vendorName, vendorsFor,
  type ConnectResult, type GeminiMediaResolution, type GeminiSafetyMode, type Protocol, type ReasoningLevel, type Region, type Status, type Vendor,
} from './model.ts';
import { S } from './strings.ts';

const PET_PAGE = 'world:desktop-pet';
const AUX_MODELS_PAGE = 'world:aux-models';

interface PetState { connected: boolean; onDesktop?: boolean; url: string | null }

/**
 * The preview's height: what is left down to the window's bottom edge, less the row of buttons under
 * it and a small margin, so the model card, the preview and its buttons fill the
 * window; it follows the window's height between these bounds.
 */
const PREVIEW_MIN = 180;
const PREVIEW_MAX = 560;
const PREVIEW_GAP = 20;

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));

async function mount(ctx: PageContext): Promise<void> {
  const { ui, root, signal } = ctx;
  const opts = { signal };
  const problem = actionProblem(ui, root.ownerDocument, signal);
  root.classList.add('home');

  /* ---------- heading ---------- */
  const guide = ui.button(S.guide, { size: 'sm', onClick: () => { void invokePanel(PET_PAGE, 'pet', 'guide', [], opts).catch((err) => problem(guide, errText(err))); } });
  guide.title = S.guideHint;
  root.append(intro(ui, S.nav, { actions: [guide] }));

  /* ---------- model ---------- */
  // one view: the service in use on the first row with its test button, the others below it; a pick fills
  // the model and key boxes under them, saved with 「保存并开始」
  const model = ui.sheet({ title: S.modelTitle });
  const modelMsg = ui.msgline('');
  modelMsg.classList.add('feedback-status');
  const call = consoleCall(signal);
  const { shown, more } = vendorsFor(LANGUAGE);
  const listed = [...shown, ...more];
  /** The service the key box is for: picked on the rows of logos. */
  let vendor: Vendor = shown[0]!;
  /** Which of the service's platforms, for a service with one per region. */
  let region: Region = defaultRegion(LANGUAGE);
  const vendorButton = (mark: string, name: string) => {
    const b = ui.h('button', 'home-vendor');
    b.type = 'button';
    const m = ui.h('span', 'home-vendormark');
    // the marks are the provider package's own static SVGs
    m.innerHTML = mark;
    b.append(m, ui.h('span', null, name));
    return b;
  };
  const vendorButtons = listed.map((v) => {
    const b = vendorButton(VENDOR_ICONS[v.id] ?? '', vendorName(v, LANGUAGE));
    b.addEventListener('click', () => pickVendor(v), opts);
    return b;
  });
  const moreButton = ui.h('button', 'home-vendor', S.more);
  moreButton.type = 'button';
  let unfolded = !more.length;
  moreButton.addEventListener('click', () => { unfolded = true; placeVendors(); }, opts);
  /** The first row: the service in use (a button that picks it) or a line saying none is, and the test. */
  const currentBox = ui.h('div', 'home-vendors home-current');
  const test = ui.button(S.test, { size: 'sm' });
  // Successful probes keep their elapsed time beside the button.
  const testMsg = ui.msgline('');
  testMsg.classList.add('home-testmsg');
  /** The second row: every other service, the ones behind 「更多」 once unfolded. */
  const otherBox = ui.h('div', 'home-vendors');
  const picker = ui.h('div', 'home-picker');
  picker.append(ui.h('span', 'home-pickerlabel', S.connectedLabel), currentBox, ui.h('span', 'home-pickerlabel', S.choicesLabel), otherBox);
  const keyInput = ui.input({});
  keyInput.type = 'password';
  keyInput.autocomplete = 'off';
  // any model name the service takes; the service's own suggestions drop down as it is typed
  const modelInput = ui.input({});
  modelInput.autocomplete = 'off';
  modelInput.spellcheck = false;
  const modelList = ui.h('datalist');
  modelList.id = 'home-model-list';
  modelInput.setAttribute('list', modelList.id);
  const keyRow = ui.rowbar();
  keyRow.classList.add('home-keyrow');
  const save = ui.button(S.saveStart, { variant: 'primary' });
  const keyField = ui.field(S.keyLabel(vendorName(vendor, LANGUAGE)), keyInput);
  const modelField = ui.field(S.modelLabel, modelInput);
  modelField.classList.add('home-modelfield');
  keyRow.append(modelField, keyField, modelList, save);

  // Optional custom base URL & wire protocol row so any vendor can route through a relay / proxy API (中转 API)
  const PROTO_LABELS: Record<Protocol, string> = {
    chat: 'OpenAI Chat',
    responses: 'OpenAI Responses',
    anthropic: 'Anthropic Messages',
    gemini: 'Gemini API',
  };
  let urlDirty = false;
  let protoDirty = false;
  let reasoningDirty = false;
  let geminiDirty = false;
  let savedHasSecret = false;
  let pickSeq = 0;
  const syncResetVisibility = () => {
    resetUrlBtn.hidden = !urlInput.value.trim() && !protocolSelect.value;
  };
  const urlInput = ui.input({
    onInput: () => { urlDirty = true; syncResetVisibility(); },
  });
  urlInput.autocomplete = 'off';
  urlInput.spellcheck = false;
  const protocolSelect = ui.select({
    value: '',
    options: [
      { value: '', label: S.protocolAuto },
      { value: 'chat', label: 'OpenAI Chat (/chat/completions)' },
      { value: 'responses', label: 'OpenAI Responses (/responses)' },
      { value: 'anthropic', label: 'Anthropic Messages' },
      { value: 'gemini', label: 'Gemini API' },
    ],
    onChange: () => { protoDirty = true; syncResetVisibility(); syncGeminiVisibility(); },
  });
  const reasoningList = ui.h('datalist');
  reasoningList.id = 'home-reasoning-presets';
  reasoningList.replaceChildren(...['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].map((val) => Object.assign(ui.h('option'), { value: val })));
  const reasoningSelect = ui.input({
    value: 'high',
    placeholder: 'none / minimal / low / medium / high / xhigh / max',
    onInput: () => { reasoningDirty = true; },
  });
  reasoningSelect.autocomplete = 'off';
  reasoningSelect.spellcheck = false;
  reasoningSelect.setAttribute('list', reasoningList.id);
  const resetUrlBtn = ui.button(S.resetDefault, {
    size: 'sm',
    onClick: () => {
      urlInput.value = '';
      protocolSelect.value = '';
      urlDirty = true;
      protoDirty = true;
      syncResetVisibility();
      syncGeminiVisibility();
    },
  });
  resetUrlBtn.hidden = true;
  const urlField = ui.field(S.customUrlLabel, urlInput);
  urlField.classList.add('home-urlfield');
  const protocolField = ui.field(S.protocolLabel, protocolSelect);
  protocolField.classList.add('home-protofield');
  const reasoningField = ui.field(S.reasoningLabel, reasoningSelect);
  reasoningField.classList.add('home-reasonfield');
  const urlRow = ui.rowbar();
  urlRow.classList.add('home-urlrow');
  urlRow.append(urlField, protocolField, reasoningField, reasoningList, resetUrlBtn);

  // Gemini-specific native options row (shown when Gemini vendor or Gemini wire protocol is active)
  const safetySelect = ui.select({
    value: 'default',
    options: [
      { value: 'default', label: S.geminiSafetyDefault },
      { value: 'relaxed', label: S.geminiSafetyRelaxed },
    ],
    onChange: () => { geminiDirty = true; },
  });
  const mediaResSelect = ui.select({
    value: 'default',
    options: [
      { value: 'default', label: S.mediaResolutionDefault },
      { value: 'low', label: S.mediaResolutionLow },
      { value: 'medium', label: S.mediaResolutionMedium },
      { value: 'high', label: S.mediaResolutionHigh },
    ],
    onChange: () => { geminiDirty = true; },
  });
  const googleSearchSw = ui.checkbox(S.googleSearchLabel, { onChange: () => { geminiDirty = true; } });
  const urlContextSw = ui.checkbox(S.urlContextLabel, { onChange: () => { geminiDirty = true; } });
  const safetyField = ui.field(S.geminiSafetyLabel, safetySelect);
  safetyField.classList.add('home-geminiselect');
  const mediaResField = ui.field(S.mediaResolutionLabel, mediaResSelect);
  mediaResField.classList.add('home-geminiselect');
  const geminiChecks = ui.h('div', 'home-geminichecks');
  geminiChecks.append(googleSearchSw.el, urlContextSw.el);
  const geminiRow = ui.rowbar();
  geminiRow.classList.add('home-geminirow');
  geminiRow.append(safetyField, mediaResField, geminiChecks);
  const isGeminiProtocol = () => {
    if (vendor.signIn) return false;
    const picked = protocolSelect.value as Protocol | '';
    if (picked) return picked === 'gemini';
    return siteOf(vendor, region).protocol === 'gemini';
  };
  const syncGeminiVisibility = () => {
    geminiRow.hidden = !isGeminiProtocol();
  };

  /** The active endpoint's service, platform and model, once the status is read. */
  let active: { vendor: Vendor | null; region: Region | null; model: string } = { vendor: null, region: null, model: '' };
  /** The active endpoint when it is none of the listed services (set up by hand on the Model page). */
  let elsewhere: { title: string; model: string } | null = null;
  /** The key box is for the endpoint in use (or one already saved on disk), whose saved key an empty box keeps. */
  const inUse = () => active.vendor === vendor && (active.region ?? region) === region;
  const canKeepSavedKey = () => inUse() || savedHasSecret;
  const getKey = ui.h('a', 'home-link', '');
  getKey.target = '_blank'; getKey.rel = 'noopener';
  const regionLink = ui.h('a', 'home-link', '');
  regionLink.href = '#';
  // a ChatGPT plan's quota is the person's to watch
  const quota = ui.h('p', 'home-note', CHATGPT_TEXT.quota);
  regionLink.addEventListener('click', (e) => {
    e.preventDefault();
    pickVendor(vendor, region === 'cn' ? 'intl' : 'cn');
  }, opts);
  /** Puts the service in use on the first row and the rest on the second; the picked one is lit. */
  const placeVendors = () => {
    const current = active.vendor;
    const label = (v: Vendor) => (v === current && active.model ? `${vendorName(v, LANGUAGE)} · ${active.model}` : vendorName(v, LANGUAGE));
    vendorButtons.forEach((b, i) => {
      const v = listed[i]!;
      const name = b.lastElementChild;
      if (name) name.textContent = label(v);
      b.classList.toggle('on', v === vendor);
    });
    if (current) currentBox.replaceChildren(vendorButtons[listed.indexOf(current)]!, test, testMsg);
    else if (elsewhere) {
      const b = vendorButton('', elsewhere.model ? `${elsewhere.title} · ${elsewhere.model}` : elsewhere.title);
      b.classList.add('on');
      b.disabled = true;
      currentBox.replaceChildren(b, test, testMsg);
    } else currentBox.replaceChildren(ui.h('span', 'home-none', S.notConnected));
    const rest = listed.filter((v) => v !== current && (unfolded || !more.includes(v) || v === vendor));
    otherBox.replaceChildren(...rest.map((v) => vendorButtons[listed.indexOf(v)]!), ...(unfolded ? [] : [moreButton]));
  };
  /** The service in use starts on its own platform, another one on the platform for the language. */
  const pickVendor = (v: Vendor, r?: Region) => {
    vendor = v;
    region = r ?? (active.vendor === v ? active.region : null) ?? defaultRegion(LANGUAGE);
    const site = siteOf(v, region);
    urlDirty = false;
    protoDirty = false;
    reasoningDirty = false;
    geminiDirty = false;
    savedHasSecret = false;
    const seq = ++pickSeq;
    placeVendors();
    keyInput.placeholder = inUse() ? S.keepKey : localized(v.keyHint, LANGUAGE);
    modelInput.value = inUse() && active.model ? active.model : v.model;
    modelList.replaceChildren(...[v.model, ...(v.models ?? [])].map((m) => Object.assign(document.createElement('option'), { value: m })));
    urlInput.value = '';
    urlInput.placeholder = S.customUrlPlaceholder(site.baseUrl);
    const autoOpt = protocolSelect.options[0];
    if (autoOpt) autoOpt.textContent = S.protocolAutoDefault(PROTO_LABELS[site.protocol]);
    protocolSelect.value = '';
    const defReasoning: ReasoningLevel = (v.defaultEffort && v.defaultEffort !== 'none') ? v.defaultEffort : 'high';
    reasoningSelect.value = defReasoning;
    safetySelect.value = 'default';
    mediaResSelect.value = 'default';
    googleSearchSw.setChecked(false);
    urlContextSw.setChecked(false);
    syncResetVisibility();
    syncGeminiVisibility();
    const label = keyField.querySelector('.fieldlabel');
    if (label) label.textContent = S.keyLabel(vendorName(v, LANGUAGE));
    getKey.textContent = S.getKey(vendorName(v, LANGUAGE));
    getKey.href = site.keyUrl;
    regionLink.hidden = !regionsOf(v).length;
    regionLink.textContent = region === 'cn' ? S.toIntl : S.toCn;
    // ChatGPT takes no key and picks its model from the plan's list once signed in
    keyField.hidden = modelField.hidden = getKey.hidden = urlRow.hidden = !!v.signIn;
    if (v.signIn) geminiRow.hidden = true;
    quota.hidden = !v.signIn;
    save.textContent = v.signIn ? CHATGPT_TEXT.go : S.saveStart;

    if (!v.signIn) {
      void readVendorEndpoint(call, v, region).then((snap) => {
        if (signal.aborted || seq !== pickSeq) return;
        savedHasSecret = snap.hasSecret;
        keyInput.placeholder = canKeepSavedKey() ? S.keepKey : localized(v.keyHint, LANGUAGE);
        if (snap.exists && !inUse() && modelInput.value === v.model && snap.model) {
          modelInput.value = snap.model;
        }
        if (!urlDirty) urlInput.value = snap.customBaseUrl;
        if (!protoDirty) protocolSelect.value = snap.protocol;
        if (!reasoningDirty) reasoningSelect.value = snap.reasoningEffort;
        if (!geminiDirty) {
          safetySelect.value = snap.safetyMode;
          mediaResSelect.value = snap.mediaResolution;
          googleSearchSw.setChecked(snap.googleSearch);
          urlContextSw.setChecked(snap.urlContext);
        }
        syncResetVisibility();
        syncGeminiVisibility();
      });
    }
  };
  pickVendor(vendor);
  const need = ui.h('p', 'home-note', S.modelNeed(vendorName(shown[0]!, LANGUAGE)));
  // in the normal mode it asks before switching to the advanced mode, where the Model page is
  const otherLink = ui.h('a', 'home-link', S.otherProvider);
  otherLink.href = '#/providers';
  otherLink.addEventListener('click', async (e) => {
    if (readMode() === 'advanced') return;
    e.preventDefault();
    if (!await ui.confirm({ title: S.toAdvancedTitle, body: S.toAdvancedBody })) return;
    requestMode('advanced');
    ctx.router.navigate(['providers']);
  }, opts);
  const tiersFold = ui.foldSheet('home-tiers', {
    title: S.auxModelsLink,
    defaultOpen: false,
  });
  const tiersBox = ui.h('div');
  tiersFold.body.append(tiersBox);

  const tiersLink = ui.h('a', 'home-link', S.auxModelsLink);
  tiersLink.href = '#';
  tiersLink.hidden = typeof ctx.mountPanel !== 'function';
  tiersLink.addEventListener('click', (e) => {
    e.preventDefault();
    (tiersFold.el as HTMLDetailsElement).open = true;
    tiersFold.el.scrollIntoView({
      behavior: motionLevel(root.ownerDocument.defaultView) === 'low' ? 'instant' : 'smooth',
      block: 'start',
    });
  }, opts);
  const links = ui.rowbar();
  links.classList.add('home-links');
  links.append(getKey, regionLink, ui.h('span', 'grow'), tiersLink, otherLink);
  model.body.append(need, picker, keyRow, urlRow, geminiRow, quota, links, modelMsg);
  root.append(model.el);

  /* ---------- pet ---------- */
  // whether the pet is on the desktop beside the title; the preview, sized so its buttons end just above
  // the window's bottom edge; the buttons under it
  const pet = ui.sheet({ title: S.petTitle });
  const petPill = ui.pill('—', 'off');
  pet.el.querySelector(':scope > h3')?.append(petPill);
  const preview = ui.h('iframe', 'home-petframe');
  const reveal = revealWhenPainted(preview, signal);
  preview.title = S.petTitle;
  const petLine = ui.rowbar();
  petLine.classList.add('home-petactions');
  const hidePet = ui.button(S.hidePet, { size: 'sm' });
  const showPet = ui.button(S.showPet, { size: 'sm' });
  const dress = ui.button(S.dress, { size: 'sm', variant: 'primary' });
  petLine.append(ui.h('span', 'grow'), hidePet, showPet, dress);
  pet.body.append(preview, petLine);
  root.append(pet.el);
  const fitPreview = () => {
    const top = preview.getBoundingClientRect().top - root.getBoundingClientRect().top + root.scrollTop;
    const below = petLine.getBoundingClientRect().bottom - preview.getBoundingClientRect().bottom;
    preview.style.setProperty('--fit', `${Math.min(PREVIEW_MAX, Math.max(PREVIEW_MIN, root.clientHeight - top - below - PREVIEW_GAP))}px`);
  };
  // the preview lends the settings window's theme color to its light, as the dressing page does
  const lendAccent = () => {
    const origin = preview.dataset.src ? new URL(preview.dataset.src).origin : null;
    const accent = getComputedStyle(root.ownerDocument.documentElement).getPropertyValue('--accent').trim();
    const mode = root.ownerDocument.documentElement.dataset.colorMode === 'dark' ? 'dark' : 'light';
    if (origin) preview.contentWindow?.postMessage({ type: 'companion:appearance', mode, accent }, origin);
  };
  preview.addEventListener('load', lendAccent, opts);
  const themeWatch = new MutationObserver(lendAccent);
  themeWatch.observe(root.ownerDocument.documentElement, { attributes: true, attributeFilter: ['data-color-mode', 'data-theme-scheme', 'style'] });
  ctx.lifecycle.add(() => themeWatch.disconnect());
  const fit = new ResizeObserver(fitPreview);
  fit.observe(root);
  fit.observe(model.el);
  ctx.lifecycle.add(() => fit.disconnect());

  /* ---------- behaviour ---------- */
  let status: Status | null = null;
  let vendorShown = false;

  const renderStatus = (st: Status) => {
    status = st;
    const mc = st.modelConnection;
    const ready = !!mc?.ready;
    need.hidden = ready;
    const at = ready && mc ? connectionVendor(mc) : null;
    const current = at?.vendor ?? null;
    active = { vendor: current, region: at?.region ?? null, model: mc?.model ?? '' };
    elsewhere = ready && !current && mc ? { title: mc.moduleTitle, model: mc.model ?? '' } : null;
    // the boxes start on the service in use, once
    if (!vendorShown && current) { vendorShown = true; pickVendor(current); }
    else {
      placeVendors();
      if (!vendor.signIn) keyInput.placeholder = canKeepSavedKey() ? S.keepKey : localized(vendor.keyHint, LANGUAGE);
    }
  };

  const refreshModel = async () => {
    try {
      const next = await readStatus(signal);
      if (signal.aborted) return;
      renderStatus(next);
    } catch { /* ignore transient poll errors and aborts */ }
  };

  const showTest = (r: ConnectResult, line = modelMsg) => {
    if (signal.aborted) return;
    line.textContent = r.ok ? S.testOk(r.ms) : '';
    if (!r.ok) problem(line === testMsg ? test : save, S.testFail(r.why ?? ''));
  };
  const testing = (line = modelMsg) => {
    line.textContent = S.testing;
    line.classList.remove('bad');
  };

  save.addEventListener('click', async () => {
    if (vendor.signIn) {
      save.disabled = true;
      modelMsg.textContent = CHATGPT_TEXT.waiting;
      modelMsg.classList.remove('bad');
      try {
        const r = await connectChatGPT(call, openInBrowser, { signal });
        if (signal.aborted) return;
        showTest({ ...r, why: r.why && signInReason(r.why, LANGUAGE) });
        if (r.ok) modelMsg.textContent = S.started;
        await refreshModel();
      } catch (err) { modelMsg.textContent = ''; problem(save, errText(err)); }
      finally { save.disabled = false; }
      return;
    }
    const key = keyInput.value.trim();
    // only an endpoint already in use or saved on disk has a key to keep
    if (!key && !canKeepSavedKey()) { keyInput.focus(); return; }
    save.disabled = true;
    const seq = pickSeq;
    try {
      testing();
      const r = await connectVendor(call, vendor, key, modelInput.value, region, {
        baseUrl: urlInput.value,
        protocol: protocolSelect.value as Protocol | '',
        reasoningEffort: reasoningSelect.value as ReasoningLevel,
        language: LANGUAGE,
        ...(isGeminiProtocol() ? {
          safetyMode: safetySelect.value as GeminiSafetyMode,
          mediaResolution: mediaResSelect.value as GeminiMediaResolution,
          googleSearch: googleSearchSw.checked,
          urlContext: urlContextSw.checked,
        } : {}),
      });
      if (signal.aborted) return;
      if (seq === pickSeq) {
        if (r.ok) {
          keyInput.value = '';
          savedHasSecret = true;
          keyInput.placeholder = S.keepKey;
          urlDirty = false;
          protoDirty = false;
          reasoningDirty = false;
          geminiDirty = false;
        }
        showTest(r);
        if (r.ok) modelMsg.textContent = S.started;
      }
      await refreshModel();
    } catch (err) {
      if (seq === pickSeq) {
        modelMsg.textContent = '';
        problem(save, errText(err));
      }
    } finally {
      save.disabled = false;
    }
  });
  test.addEventListener('click', async () => {
    const name = status?.modelConnection?.name;
    if (!name) return;
    test.disabled = true;
    testing(testMsg);
    try { showTest(await testEndpoint(call, name), testMsg); }
    catch (err) { testMsg.textContent = ''; problem(test, errText(err)); }
    finally { test.disabled = false; }
  });

  /* pet */
  let petState: PetState | null = null;
  const refreshPet = async () => {
    try {
      petState = await invokePanel<PetState>(PET_PAGE, 'pet', 'state', [], opts);
    } catch { petState = null; }
    if (signal.aborted) return;
    const onDesktop = petState?.onDesktop === true;
    petPill.textContent = onDesktop ? S.petShown : S.petHidden;
    petPill.className = `pill ${onDesktop ? 'on' : 'off'}`;
    hidePet.disabled = !onDesktop;
    if (petState?.url && preview.dataset.src !== petState.url) {
      preview.dataset.src = petState.url;
      reveal.pend();
      preview.src = petState.url;
    }
  };
  const petCall = (method: string) => invokePanel(PET_PAGE, 'pet', method, [], opts).catch(() => null);
  showPet.addEventListener('click', async () => {
    // a hidden window comes back by opening it again
    await petCall('closeWindow');
    await petCall('openWindow');
    ctx.lifecycle.timeout(() => void refreshPet(), 1500);
  });
  hidePet.addEventListener('click', async () => {
    await petCall('hideWindow');
    ctx.lifecycle.timeout(() => void refreshPet(), 400);
  });
  dress.addEventListener('click', () => ctx.router.navigate(['dress']));

  /* ---------- color scheme ---------- */
  root.append(schemesCard(ctx, S.schemeTitle));

  /* ---------- auxiliary models (independent world:aux-models plugin) ---------- */
  const mountTiers = typeof ctx.mountPanel === 'function'
    ? (() => {
      root.append(tiersFold.el);
      return ctx.mountPanel(AUX_MODELS_PAGE, 'tiers', tiersBox).then((d) => ctx.lifecycle.own(d)).catch(() => {
        if (!signal.aborted) {
          tiersFold.el.remove();
          tiersLink.hidden = true;
        }
      });
    })()
    : Promise.resolve();

  await Promise.all([refreshModel(), refreshPet(), mountTiers]);
  ctx.lifecycle.interval(() => {
    if (!root.ownerDocument.hidden) {
      void refreshModel();
      void refreshPet();
    }
  }, 2000);
}

export const homePage: Page = {
  route: 'home',
  label: S.nav,
  icon: 'play',
  mount,
};
