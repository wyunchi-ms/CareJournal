export function normalizedEndpoint(endpoint: string) {
  let url: URL
  try {
    url = new URL(endpoint.trim())
  } catch {
    throw new Error('请输入有效的云同步服务器地址')
  }
  const loopback = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]'
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    throw new Error('云同步服务器必须使用 HTTPS')
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error('服务器地址不能包含账号、查询参数或片段')
  }
  return url.toString().replace(/\/+$/, '')
}
