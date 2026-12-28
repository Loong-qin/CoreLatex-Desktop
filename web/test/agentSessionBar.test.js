// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { createApp, nextTick } from 'vue';
import AgentSessionBar from '../src/components/editor/AgentSessionBar.vue';

it('labels untitled chats by project sequence and selects by the original chat ID', async () => {
  const root = document.createElement('div');
  const onSelect = vi.fn();
  const app = createApp(AgentSessionBar, {
    chats: [{ id: 35, seq: 2, pinned: true }, { id: 51, seq: 4 }, { id: 65, seq: 5, title: '主稿' }],
    activeChatId: '35', onSelect,
  });
  app.mount(root);
  try {
    expect(root.querySelector('.session-title').textContent).toBe('会话 #2');
    root.querySelector('.session-trigger').click();
    await nextTick();
    expect([...root.querySelectorAll('.session-item-name')].map(node => node.textContent))
      .toEqual(['对话 #2', '对话 #4', '主稿']);
    root.querySelectorAll('.session-item-main')[1].click();
    expect(onSelect).toHaveBeenCalledWith(51);
  } finally {
    app.unmount();
  }
});
