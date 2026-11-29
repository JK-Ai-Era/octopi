import { describe, it, expect } from 'vitest';

import {
  getBuiltinTools,
  createShellTool,
  createFileReadTool,
  createFileWriteTool,
  createFileDeleteTool,
  createFileListTool,
  createFileSearchTool,
} from '@octopi-agent/engine';
import {
  getBuiltinTools as harnessGetBuiltinTools,
  createShellTool as harnessCreateShellTool,
  createFileReadTool as harnessCreateFileReadTool,
  createFileWriteTool as harnessCreateFileWriteTool,
  createFileDeleteTool as harnessCreateFileDeleteTool,
  createFileListTool as harnessCreateFileListTool,
  createFileSearchTool as harnessCreateFileSearchTool,
} from '@octopi-agent/engine/harness';

/**
 * 导出面契约：文件工具工厂族必须从包根与 harness 桶可直达。
 *
 * `createFileSearchTool` 曾只在 `tools/index.ts` 可达，两个顶层桶漏导——外部宿主
 * 想搭只读沙箱（read/list/search 三件套）只能 `getBuiltinTools()` 全量再过滤，
 * 与 read/list 的直导口径不对称；`createFileDeleteTool` 的根桶漏导同日补齐。具名导入即编译期锚：导出被删测试直接红。
 */
describe('tool factory export surface', () => {
  it('package root exposes the file-tool factories', () => {
    for (const factory of [
      getBuiltinTools,
      createShellTool,
      createFileReadTool,
      createFileWriteTool,
      createFileDeleteTool,
      createFileListTool,
      createFileSearchTool,
    ]) {
      expect(typeof factory).toBe('function');
    }
  });

  it('harness barrel exposes the file-tool factories (incl. delete)', () => {
    for (const factory of [
      harnessGetBuiltinTools,
      harnessCreateShellTool,
      harnessCreateFileReadTool,
      harnessCreateFileWriteTool,
      harnessCreateFileDeleteTool,
      harnessCreateFileListTool,
      harnessCreateFileSearchTool,
    ]) {
      expect(typeof factory).toBe('function');
    }
  });
});
