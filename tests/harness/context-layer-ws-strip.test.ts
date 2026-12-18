/**
 * WS 广播剥离 layer content 的辅助行为（纯函数语义，经 snapshot 对照）
 */

import { describe, it, expect } from 'vitest';
import { buildContextLayersSnapshot } from '@octopi-agent/engine/harness/context/layer-snapshot.js';
import type { AssembleManifest } from '@octopi-agent/engine/harness/context/layer-types.js';

/** 与 gateway stripLayerContentFromEvent 相同的剥离逻辑 */
function stripManifestContent(manifest: AssembleManifest): AssembleManifest {
  return {
    ...manifest,
    layers: manifest.layers.map(({ content: _c, ...rest }) => rest),
  };
}

describe('WS strip layer content', () => {
  it('剥离后 snapshot 无 content，但状态仍在', () => {
    const manifest: AssembleManifest = {
      sessionId: 's1',
      systemBudget: 1000,
      usedTokens: 100,
      shares: {},
      layers: [
        {
          id: 'persona',
          included: true,
          tokens: 100,
          priority: 100,
          order: 20,
          droppable: false,
          content: '# secret persona',
          preview: '# secret…',
        },
      ],
    };
    const full = buildContextLayersSnapshot({ manifest });
    expect(full.layers.find((l) => l.id === 'persona')?.content).toContain('secret');

    const stripped = buildContextLayersSnapshot({
      manifest: stripManifestContent(manifest),
    });
    const p = stripped.layers.find((l) => l.id === 'persona');
    expect(p?.content).toBeUndefined();
    expect(p?.preview).toBeTruthy();
    expect(p?.included).toBe(true);
  });

  it('消息插槽剥离 content 后 preview 与 meta 保留', () => {
    const slots = [
      {
        tag: 'knowledge_grounding' as const,
        status: 'included' as const,
        included: true,
        tokens: 10,
        chars: 40,
        meta: { mode: 'inject' },
        preview: 'preview…',
        content: 'full secret grounding text',
      },
    ];
    const stripped = slots.map(({ content: _c, ...rest }) => rest);
    expect(stripped[0]).not.toHaveProperty('content');
    expect(stripped[0]?.preview).toBe('preview…');
    expect(stripped[0]?.meta).toEqual({ mode: 'inject' });
  });
});
