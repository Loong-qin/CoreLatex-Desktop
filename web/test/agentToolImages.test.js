// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp, nextTick } from 'vue';
import AgentToolImages from '../src/components/editor/AgentToolImages.vue';

vi.mock('../src/api.js', () => ({
  api: { raw: async () => ({ blob: async () => new Blob(['image'], { type: 'image/png' }) }) },
}));

const images = [1, 2].map(n => ({ id: `s${n}`, label: `第 ${n} 页`, page: n, url: `/api/projects/p/agent/artifacts/s${n}` }));
let app, host;
async function flush() { for (let i = 0; i < 5; i++) { await Promise.resolve(); await nextTick(); } }
async function mount() {
  URL.createObjectURL = vi.fn(() => `blob:mock-${URL.createObjectURL.mock.calls.length}`);
  URL.revokeObjectURL = vi.fn();
  host = document.createElement('div');
  document.body.append(host);
  app = createApp(AgentToolImages, { images });
  app.mount(host);
  await flush();
  return { host };
}
afterEach(() => { app?.unmount(); host?.remove(); });

async function openImagePreview() {
  const { host } = await mount();
  host.querySelector('.tool-image-button').click();
  await flush();
  const dialog = document.querySelector('.tool-image-dialog');
  const stage = dialog.querySelector('.tool-image-stage');
  const scale = () => dialog.querySelector('.tool-image-scale').textContent;
  const button = label => dialog.querySelector(`[aria-label="${label}"]`);
  async function wheel(deltaY, keys = { ctrlKey: true }) {
    const event = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY, clientX: 160, clientY: 220, ...keys });
    stage.querySelector('img').dispatchEvent(event);
    await flush();
    return event;
  }
  return { dialog, stage, scale, button, wheel };
}

describe('image preview wheel zoom', () => {
  it('keeps normal scrolling and consumes Ctrl/Meta zoom only inside the image stage', async () => {
    const { dialog, stage, scale, wheel } = await openImagePreview();
    const bubbled = vi.fn();
    dialog.addEventListener('wheel', bubbled);
    expect((await wheel(-100, {})).defaultPrevented).toBe(false);
    expect(bubbled).toHaveBeenCalledTimes(1);
    expect(scale()).toBe('适应');
    expect((await wheel(-100)).defaultPrevented).toBe(true);
    expect(scale()).toBe('125%');
    expect(stage.querySelector('img').style.width).toBe('125%');
    expect((await wheel(100, { metaKey: true })).defaultPrevented).toBe(true);
    expect(scale()).toBe('100%');
    expect(bubbled).toHaveBeenCalledTimes(1);
    expect((await wheel(100, {})).defaultPrevented).toBe(false);
    expect(bubbled).toHaveBeenCalledTimes(2);
    const outside = new WheelEvent('wheel', { deltaY: -100, ctrlKey: true, bubbles: true, cancelable: true });
    dialog.querySelector('.tool-image-toolbar').dispatchEvent(outside);
    await flush();
    expect(outside.defaultPrevented).toBe(false);
    expect(scale()).toBe('100%');
  });

  it('clamps at both limits and resets zoom on page change and fit', async () => {
    const { stage, scale, button, wheel } = await openImagePreview();
    for (let i = 0; i < 8; i++) await wheel(-100);
    expect(scale()).toBe('400%');
    expect(button('放大').disabled).toBe(true);
    stage.scrollLeft = 75;
    stage.scrollTop = 90;
    button('下一张').click(); await flush();
    expect([stage.scrollLeft, stage.scrollTop]).toEqual([0, 0]);
    expect(stage.querySelector('img').alt).toBe('第 2 页');
    expect(scale()).toBe('适应');
    for (let i = 0; i < 8; i++) await wheel(100);
    expect(scale()).toBe('25%');
    expect(button('缩小').disabled).toBe(true);
    await wheel(-100);
    expect(scale()).toBe('31%');
    button('适应窗口').click(); await flush();
    expect(stage.classList.contains('fit')).toBe(true);
    await wheel(-100);
    expect(scale()).toBe('125%');
  });

  it('keeps the image point under the pointer when zooming', async () => {
    const { stage, wheel } = await openImagePreview();
    const img = stage.querySelector('img');
    const factor = () => (parseFloat(img.style.width) || 400) / 400;
    stage.getBoundingClientRect = () => new DOMRect(40, 20, 400, 320);
    img.getBoundingClientRect = () => new DOMRect(40 - stage.scrollLeft, 20 - stage.scrollTop, 400 * factor(), 320 * factor());
    Object.defineProperties(stage, {
      clientWidth: { value: 400 }, clientHeight: { value: 320 },
      scrollWidth: { get: () => 400 * factor() }, scrollHeight: { get: () => 320 * factor() },
    });
    await wheel(-100);
    expect(img.style.width).toBe('500px');
    // The pointer is 120 by 200 pixels from the image origin at 100%.
    expect(stage.scrollLeft).toBeCloseTo(30);
    expect(stage.scrollTop).toBeCloseTo(50);
    await wheel(100);
    expect(stage.scrollLeft).toBeCloseTo(0);
    expect(stage.scrollTop).toBeCloseTo(0);
  });
});
