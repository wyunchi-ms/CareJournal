export function normalizedEndpoint(endpoint: string) {
  let url: URL
  try {
    url = new URL(endpoint.trim())
  } catch {
    throw new Error('请输入有效的云同步服务器地址')
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error('云同步服务器地址必须使用 http:// 或 https://')
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error('服务器地址不能包含账号、查询参数或片段')
  }
  return url.toString().replace(/\/+$/, '')
}
