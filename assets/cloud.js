/* 云服务客户端：全局唯一实例，所有模块复用 */
(function () {
  const PUBLIC_CONFIG = {
    endpoint: 'https://ai-customer-service-57536.app.workbuddy.host',
    oauthRelayBaseUrl: 'https://www.workbuddy.cn/v2/as/genie-baas/oauth',
    publishableKey: 'wbpk_7czmsGsgyo08f5Ouc9zsvF_YjMZRRtr2gtvAI1M9tVoh6eLUbHCS6J6',
  };

  const sdk = window.WorkBuddyCloud;
  const cloud = sdk ? sdk.createWorkBuddyCloud(PUBLIC_CONFIG) : null;

  function normalizeError(error) {
    const raw = (error && (error.message || error.details || error.hint)) || '请求失败，请稍后重试';
    const text = String(raw);
    if (text.includes('FORBIDDEN')) return new Error('管理访问码不正确');
    if (text.includes('INVALID_SESSION')) return new Error('会话标识无效，请刷新页面后重试');
    if (text.includes('INVALID_INPUT')) return new Error('内容不能为空，且不要超过长度限制');
    if (text.includes('INVALID_ROLE')) return new Error('消息角色无效');
    if (text.includes('INVALID_RATING')) return new Error('评分需要在 1-5 之间');
    if (text.includes('INVALID_STATUS')) return new Error('会话状态无效');
    if (text.includes('WEAK_CODE')) return new Error('新访问码至少 8 位');
    return new Error(text);
  }

  async function rpc(name, params) {
    if (!cloud) throw new Error('云服务未加载，请检查网络后刷新页面');
    const { data, error } = await cloud.database.rpc(name, params || {});
    if (error) throw normalizeError(error);
    return data;
  }

  window.CSCloud = {
    cloud,
    rpc,
    PUBLIC_CONFIG,
    ready: Boolean(cloud),
    normalizeError,
  };
})();
