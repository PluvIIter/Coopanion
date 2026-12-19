/**
 * Shared RPC bridge allowing each atomic World panel to inspect and bind
 * only its own model capability slots against the single `ModelPoolStore` SSOT.
 */
import type { ModelPoolStore, ModelSlotId, PluginModelSlotsView } from 'companion-runtime';

export interface PluginModelSlotsBridge {
  get(): PluginModelSlotsView;
  bind(slot: ModelSlotId, profileId: string | null): Promise<PluginModelSlotsView>;
}

export function createModelSlotsBridge(
  pool: ModelPoolStore,
  slotIds: readonly ModelSlotId[],
): PluginModelSlotsBridge {
  const allowed = new Set<ModelSlotId>(slotIds);
  return {
    get: () => pool.getSlotsView(slotIds),
    bind: async (slot, profileId) => {
      if (!allowed.has(slot)) {
        throw new Error(`此扩展无权绑定模型槽位: ${String(slot)}`);
      }
      const marks = pool.markSeq();
      pool.bindSlot(slot, profileId);
      await pool.flushStrictSince(marks);
      return pool.getSlotsView(slotIds);
    },
  };
}
