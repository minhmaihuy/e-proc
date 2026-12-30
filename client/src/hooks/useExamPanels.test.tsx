import { act, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useExamPanels } from './useExamPanels';

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  Reflect.deleteProperty(document, 'fullscreenElement');
});

it('ignores a transient change and reports one sustained panel per opening', () => {
  vi.useFakeTimers();
  Object.defineProperty(document, 'fullscreenElement', { configurable: true, value: document.documentElement });
  let width = 1200;
  vi.spyOn(document.documentElement, 'getBoundingClientRect').mockImplementation(() => ({ width } as DOMRect));
  const report = vi.fn();
  const { unmount } = renderHook(() => useExamPanels(true, report));
  const tick = (next: number, count: number) => {
    width = next;
    act(() => { vi.advanceTimersByTime(1500 * count); });
  };
  tick(800, 1);
  tick(1200, 1);
  expect(report).not.toHaveBeenCalled();
  tick(900, 6);
  expect(report).toHaveBeenCalledTimes(1);
  expect(report).toHaveBeenCalledWith('extension_panel');
  tick(1200, 1);
  tick(900, 2);
  expect(report).toHaveBeenCalledTimes(2);
  unmount();
  expect(vi.getTimerCount()).toBe(0);
});
