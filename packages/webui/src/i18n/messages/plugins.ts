/**
 * i18n 分片：plugins — PluginsPanel（设置页「插件」tab；arch/plugin-management-webui.md §3）。
 * 契约见 arch/i18n-extraction-spec.md。
 *
 * @module
 */

export const zh = {
  // PluginsPanel
  'pluginsPanel.title': '插件',
  'pluginsPanel.subtitle':
    '插件是受信的进程内扩展，贡献 tools / commands / hooks / services / providers / channels。此处盘点运行态与配置；插件配置属安全字段，修改保存后需重启生效。',
  'pluginsPanel.loading': '加载中…',
  'pluginsPanel.loadError': '加载失败：{error}',
  'pluginsPanel.empty': '未发现插件（loadPaths 为空或目录下无 octopi.plugin.json）。',
  'pluginsPanel.retry': '重试',
  'pluginsPanel.selectPrompt': '选择左侧插件查看详情。',
  'pluginsPanel.detailTitle': '插件详情',
  'pluginsPanel.detailLoadError': '详情加载失败：{error}',

  // 状态徽标
  'pluginsPanel.statusRegistered': '运行中',
  'pluginsPanel.statusDisabled': '已禁用',
  'pluginsPanel.statusFailed': '失败',
  'pluginsPanel.staleNote': '刷新失败，以上为上次加载的数据',

  // P2 写面（启停；写盘恒 restart-required）
  'pluginsPanel.toggleEnable': '启用',
  'pluginsPanel.toggleDisable': '禁用',
  'pluginsPanel.toggleBlockedByPolicy': 'allow/block 清单判定优先，entries 启停不生效',
  'pluginsPanel.togglePathId': 'manifest 读失败行不可启停',
  'pluginsPanel.restartBanner': '已保存 · 需重启生效（安全字段不热生效；重启前配置漂移守卫会拒绝新 run）',
  'pluginsPanel.dismiss': '知道了',
  'pluginsPanel.writeError': '保存失败：{error}',
  'pluginsPanel.disableReferencedConfirm':
    '禁用后：重启前，配置漂移守卫会拒绝所有新 run；重启后，以下引用失效，新 run 启动时会因 provider 构造失败而直接报错：\n- {refs}\n{hint}\n（恢复：重新启用并重启）\n\n确定禁用？',
  // 降级指引（仅 provider 类引用给）：增强适配型插件客观有通用协议退路；
  // B 层声明式降级（manifest base 声明，挂 P5 provider 插件）落地后此提示升级为机制
  'pluginsPanel.degradeHint':
    '降级路径：若该插件只是协议增强适配，服务仍可用通用协议运行——移除对应 provider 配置的 plugin 键并配置 baseUrl（丢弃增强功能）。',

  // P2b 配置编辑（合并语义）
  'pluginsPanel.configEdit': '编辑配置',
  'pluginsPanel.configSave': '保存配置',
  'pluginsPanel.configCancel': '取消',
  'pluginsPanel.configRemoveKey': '删除',
  'pluginsPanel.configNewKey': '新键名',
  'pluginsPanel.configNewValue': '值（JSON 或文本）',
  'pluginsPanel.configEditHint': '值按 JSON 解析，失败按字符串保存；密钥键留空保持现值，删除为显式移除。',
  'pluginsPanel.secretKeepPlaceholder': '密钥已配置，留空保持',

  // P3 诊断视图（doctor 单源 engine）
  'pluginsPanel.doctorTitle': 'doctor 检查（PLG0xx）',
  'pluginsPanel.doctorUnavailable': 'doctor 未运行（检查失败或目录不可读）',
  'pluginsPanel.sectionDiagnosticsLoader': 'loader 诊断',

  // 启停判定来源（decidedBy，判定单源在 engine resolvePluginEnableState）
  'pluginsPanel.decidedByBlockList': '被 blockList 拦截',
  'pluginsPanel.decidedByAllowList': '不在 allowList',
  'pluginsPanel.decidedByEntries': 'entries 配置',
  'pluginsPanel.decidedByManifest': 'manifest 缺省',
  'pluginsPanel.decidedByDefault': '缺省启用',

  // 详情分区
  'pluginsPanel.sectionBasic': '基本信息',
  'pluginsPanel.sectionContributions': '贡献',
  'pluginsPanel.sectionDependencies': '依赖与别名',
  'pluginsPanel.sectionConfig': '配置',
  'pluginsPanel.sectionConfigSchema': 'configSchema（只读）',
  'pluginsPanel.sectionDiagnostics': '诊断',
  'pluginsPanel.sectionReferences': '反向引用（禁用预警）',

  // 字段
  'pluginsPanel.fieldId': 'id',
  'pluginsPanel.fieldName': '名称',
  'pluginsPanel.fieldVersion': '版本',
  'pluginsPanel.fieldApiVersion': 'API 版本',
  'pluginsPanel.fieldEngine': '引擎范围',
  'pluginsPanel.fieldEntry': '入口声明',
  'pluginsPanel.fieldPath': '路径',
  'pluginsPanel.sourceFactory': '出厂插件',
  'pluginsPanel.sourceLoadPath': 'loadPaths',
  'pluginsPanel.engineCompatible': '兼容',
  'pluginsPanel.engineIncompatible': '不兼容（需 {range}）',

  // 空态/降级
  'pluginsPanel.noContributions': '无贡献声明',
  'pluginsPanel.contributionsUnknown': '贡献未知（manifest 不可读）',
  'pluginsPanel.noDependencies': '无',
  'pluginsPanel.noReferences': '未发现配置引用',
  'pluginsPanel.refCount': '引用 {count}',
  'pluginsPanel.noDiagnostics': '无诊断记录',
  'pluginsPanel.configNotSet': '未配置（entries 无此插件条目）',
  'pluginsPanel.secretRedacted': '密钥键已脱敏，不回显',
  'pluginsPanel.secretsMaskedUnknown': '密钥面未知（manifest 不可读），配置值已全部脱敏',
  'pluginsPanel.configKey': '配置键',
  'pluginsPanel.hookPolicy': 'hook 执行策略',

  // 全局诊断
  'pluginsPanel.issuesTitle': '全局发现诊断（非单个插件）',
  'pluginsPanel.stageLabel': '阶段',
  'pluginsPanel.reasonLabel': '原因',
} as const;

export const en: Record<keyof typeof zh, string> = {
  // PluginsPanel
  'pluginsPanel.title': 'Plugins',
  'pluginsPanel.subtitle':
    'Plugins are trusted in-process extensions contributing tools / commands / hooks / services / providers / channels. Inventory and configuration live here; plugin config is a security field — changes take effect after a restart.',
  'pluginsPanel.loading': 'Loading…',
  'pluginsPanel.loadError': 'Failed to load: {error}',
  'pluginsPanel.empty': 'No plugins found (loadPaths empty or no octopi.plugin.json in those directories).',
  'pluginsPanel.retry': 'Retry',
  'pluginsPanel.selectPrompt': 'Select a plugin on the left to view details.',
  'pluginsPanel.detailTitle': 'Plugin detail',
  'pluginsPanel.detailLoadError': 'Failed to load detail: {error}',

  // Status badges
  'pluginsPanel.statusRegistered': 'Running',
  'pluginsPanel.statusDisabled': 'Disabled',
  'pluginsPanel.statusFailed': 'Failed',
  'pluginsPanel.staleNote': 'Refresh failed — showing the previously loaded list',

  // P2 write surface (enable/disable; writes are always restart-required)
  'pluginsPanel.toggleEnable': 'Enable',
  'pluginsPanel.toggleDisable': 'Disable',
  'pluginsPanel.toggleBlockedByPolicy': 'allow/block list decision wins — entries toggle has no effect',
  'pluginsPanel.togglePathId': 'manifest-failure rows cannot be toggled',
  'pluginsPanel.restartBanner':
    'Saved · takes effect after restart (security field, never hot-applied; the drift guard refuses new runs until restart)',
  'pluginsPanel.dismiss': 'Got it',
  'pluginsPanel.writeError': 'Save failed: {error}',
  'pluginsPanel.disableReferencedConfirm':
    'After disabling: until restart the drift guard refuses all new runs; after restart these references break and every new run fails at startup on provider construction:\n- {refs}\n{hint}\n(recovery: re-enable and restart)\n\nDisable anyway?',
  // Degrade hint (provider refs only): enhancement adapters have a generic-protocol
  // fallback path; becomes mechanism once B-layer declared fallback (manifest base, P5) lands
  'pluginsPanel.degradeHint':
    'Degradation path: if the plugin is only a protocol enhancement adapter, the service can still run on the generic protocol — remove the plugin key from the provider entry and configure baseUrl (enhancements lost).',

  // P2b config editor (merge semantics)
  'pluginsPanel.configEdit': 'Edit config',
  'pluginsPanel.configSave': 'Save config',
  'pluginsPanel.configCancel': 'Cancel',
  'pluginsPanel.configRemoveKey': 'Remove',
  'pluginsPanel.configNewKey': 'new key',
  'pluginsPanel.configNewValue': 'value (JSON or text)',
  'pluginsPanel.configEditHint':
    'Values are parsed as JSON, falling back to plain strings; leave a secret key empty to keep its current value; removal is explicit.',
  'pluginsPanel.secretKeepPlaceholder': 'secret stored — leave empty to keep',

  // P3 diagnostics view (doctor single source in engine)
  'pluginsPanel.doctorTitle': 'doctor checks (PLG0xx)',
  'pluginsPanel.doctorUnavailable': 'doctor not run (check failed or directory unreadable)',
  'pluginsPanel.sectionDiagnosticsLoader': 'loader diagnostics',

  // Enable decision source
  'pluginsPanel.decidedByBlockList': 'blocked by blockList',
  'pluginsPanel.decidedByAllowList': 'not in allowList',
  'pluginsPanel.decidedByEntries': 'entries config',
  'pluginsPanel.decidedByManifest': 'manifest default',
  'pluginsPanel.decidedByDefault': 'enabled by default',

  // Detail sections
  'pluginsPanel.sectionBasic': 'Basics',
  'pluginsPanel.sectionContributions': 'Contributions',
  'pluginsPanel.sectionDependencies': 'Dependencies & aliases',
  'pluginsPanel.sectionConfig': 'Configuration',
  'pluginsPanel.sectionConfigSchema': 'configSchema (read-only)',
  'pluginsPanel.sectionDiagnostics': 'Diagnostics',
  'pluginsPanel.sectionReferences': 'Reverse references (disable impact)',

  // Fields
  'pluginsPanel.fieldId': 'id',
  'pluginsPanel.fieldName': 'Name',
  'pluginsPanel.fieldVersion': 'Version',
  'pluginsPanel.fieldApiVersion': 'API version',
  'pluginsPanel.fieldEngine': 'Engine range',
  'pluginsPanel.fieldEntry': 'Entry',
  'pluginsPanel.fieldPath': 'Path',
  'pluginsPanel.sourceFactory': 'Factory plugin',
  'pluginsPanel.sourceLoadPath': 'loadPaths',
  'pluginsPanel.engineCompatible': 'compatible',
  'pluginsPanel.engineIncompatible': 'incompatible (needs {range})',

  // Empty states
  'pluginsPanel.noContributions': 'No contributions declared',
  'pluginsPanel.contributionsUnknown': 'Contributions unknown (manifest unreadable)',
  'pluginsPanel.noDependencies': 'None',
  'pluginsPanel.noReferences': 'No config references found',
  'pluginsPanel.refCount': '{count} referenced',
  'pluginsPanel.noDiagnostics': 'No diagnostics',
  'pluginsPanel.configNotSet': 'Not configured (no entries item for this plugin)',
  'pluginsPanel.secretRedacted': 'Secret keys redacted, never echoed',
  'pluginsPanel.secretsMaskedUnknown': 'Secret surface unknown (manifest unreadable) — all config values masked',
  'pluginsPanel.configKey': 'Config key',
  'pluginsPanel.hookPolicy': 'Hook policy',

  // Global diagnostics
  'pluginsPanel.issuesTitle': 'Global discovery diagnostics (not a single plugin)',
  'pluginsPanel.stageLabel': 'Stage',
  'pluginsPanel.reasonLabel': 'Reason',
};
