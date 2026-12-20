/**
 * Browser-only panel bundle for `cortico-world-os-sensors`.
 * Uses `import type` only from Node-bearing packages.
 */
import type { WebUiClientBundle, WebUiPanel } from 'cortico/web/shared/client-panel.ts';
import type { OsSensorsConfig, OsSensorsStatusView } from '../../context/os-sensors-module.ts';
import { OS_SENSORS_TEXT } from './strings.ts';

export const osSensorsPanel: WebUiPanel = {
  mount(ctx) {
    const { ui, signal, language } = ctx;
    const doc = ctx.root.ownerDocument;
    const t = OS_SENSORS_TEXT[language ?? 'zh'] ?? OS_SENSORS_TEXT.en;
    const wrap = ui.h('div', 'companion-section-group');
    let saving = 0;
    let seq = 0;

    const sheet = ui.sheet({ title: t.title });
    const privacyNote = ui.h('p', 'home-note', t.privacyNote);
    privacyNote.hidden = true;
    const msg = ui.msgline('');

    const enSw = ui.checkbox(t.enabledCheck, { onChange: (on) => void save({ enabled: on }) });
    const mediaSw = ui.checkbox(t.mediaCheck, { onChange: (on) => void save({ mediaEnabled: on }) });
    const hwSw = ui.checkbox(t.hardwareCheck, { onChange: (on) => void save({ hardwareEnabled: on }) });
    const notifSw = ui.checkbox(t.notificationsCheck, { onChange: (on) => void save({ notificationsEnabled: on }) });
    const clipSw = ui.checkbox(t.clipboardCheck, { onChange: (on) => void save({ clipboardEnabled: on }) });

    const blockArea = doc.createElement('textarea');
    blockArea.rows = 3;
    blockArea.style.width = '100%';
    const blockBtn = ui.button(t.saveBlocklistBtn, {
      size: 'sm',
      onClick: () => {
        const list = blockArea.value.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
        void save({ notificationBlocklist: list });
      },
    });
    const blockRow = ui.h('div', 'field-row');
    const blockBox = ui.h('div');
    blockBox.append(blockArea, blockBtn);
    blockRow.append(ui.h('label', null, t.blocklistLabel), blockBox);

    const statusNote = ui.h('p', 'home-note');

    const r1 = ui.h('div', 'field-row'); r1.append(ui.h('label', null, t.enabledLabel), enSw.el);
    const r2 = ui.h('div', 'field-row'); r2.append(ui.h('label', null, t.mediaLabel), mediaSw.el);
    const r3 = ui.h('div', 'field-row'); r3.append(ui.h('label', null, t.hardwareLabel), hwSw.el);
    const r4 = ui.h('div', 'field-row'); r4.append(ui.h('label', null, t.notificationsLabel), notifSw.el);
    const r5 = ui.h('div', 'field-row'); r5.append(ui.h('label', null, t.clipboardLabel), clipSw.el);

    sheet.body.append(privacyNote, r1, r2, r3, r4, blockRow, r5, statusNote, msg);
    wrap.append(sheet.el);
    ctx.root.append(wrap);

    const apply = (st: OsSensorsStatusView) => {
      const c = st.config;
      privacyNote.hidden = !st.privacyMode;
      enSw.setChecked(c.enabled);
      mediaSw.setChecked(c.mediaEnabled);
      hwSw.setChecked(c.hardwareEnabled);
      notifSw.setChecked(c.notificationsEnabled);
      clipSw.setChecked(c.clipboardEnabled);
      r2.hidden = !c.enabled;
      r3.hidden = !c.enabled;
      r4.hidden = !c.enabled;
      r5.hidden = !c.enabled;
      blockRow.hidden = !c.enabled || !c.notificationsEnabled;
      if (doc.activeElement !== blockArea) blockArea.value = c.notificationBlocklist.join('\n');

      const parts: string[] = [];
      if (c.mediaEnabled) parts.push(`${t.statusMedia}: ${st.media ? `${st.media.title}` : t.none}`);
      if (c.hardwareEnabled) {
        const mutedText = (language ?? 'zh').startsWith('zh') ? '静音' : 'Mute';
        parts.push(`${t.statusAudio}: ${st.audio ? (st.audio.muted ? mutedText : `${st.audio.volumePct}%`) : t.none}`);
        if (st.battery) parts.push(`${t.statusBattery}: ${st.battery.percent}%`);
      }
      if (c.notificationsEnabled) parts.push(`${t.statusNotifications}: ${st.notificationCount}`);
      if (c.clipboardEnabled) parts.push(`${t.statusClipboard}: ${st.clipboardPreview ? `${st.clipboardPreview.slice(0, 40)}` : t.none}`);
      statusNote.textContent = parts.join(' · ');
    };

    const save = async (patch: Partial<OsSensorsConfig>) => {
      saving += 1;
      const mySeq = ++seq;
      msg.classList.remove('bad');
      msg.textContent = t.saving;
      try {
        const next = await ctx.invoke<OsSensorsStatusView>('save', [patch]);
        if (signal.aborted || mySeq !== seq) return;
        msg.textContent = t.saved;
        apply(next);
      } catch (e) {
        if (!signal.aborted && mySeq === seq) {
          msg.classList.add('bad');
          msg.textContent = e instanceof Error ? e.message : String(e);
        }
      } finally {
        saving = Math.max(0, saving - 1);
      }
    };

    const sync = async () => {
      const s = seq;
      try {
        const st = await ctx.invoke<OsSensorsStatusView>('status', []);
        if (signal.aborted || saving > 0 || s !== seq) return;
        apply(st);
      } catch { /* retry next poll */ }
    };

    void sync();
    ctx.interval(() => { if (!doc.hidden) void sync(); }, 5_000);
  },
};

export const bundle: WebUiClientBundle = {
  panels: { 'os-sensors': osSensorsPanel },
};

export default bundle;
