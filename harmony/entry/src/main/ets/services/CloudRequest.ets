import { http } from '@kit.NetworkKit';
import { util } from '@kit.ArkTS';

interface CloudResponse {
  status: number;
  bodyBase64: string;
}

export async function cloudRequest(
  method: string, url: string, headers: string, bodyBase64: string, readTimeout: number
): Promise<string> {
  const secure = /^https:\/\/[^/?#]+(?:[/?#]|$)/i.test(url);
  const local = /^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:[/?#]|$)/i.test(url);
  if (!secure && !local) throw new Error('云端请求需要 HTTPS');
  let requestMethod: http.RequestMethod;
  switch (method.toUpperCase()) {
    case 'GET': requestMethod = http.RequestMethod.GET; break;
    case 'POST': requestMethod = http.RequestMethod.POST; break;
    case 'PUT': requestMethod = http.RequestMethod.PUT; break;
    default: throw new Error('不支持的云端请求方法');
  }
  const client = http.createHttp();
  const base64 = new util.Base64Helper();
  try {
    const options: http.HttpRequestOptions = {
      method: requestMethod,
      header: JSON.parse(headers) as Record<string, string>,
      readTimeout,
      maxRedirects: 0,
      usingCache: false,
      expectDataType: http.HttpDataType.ARRAY_BUFFER
    };
    if (requestMethod !== http.RequestMethod.GET) {
      const body = base64.decodeSync(bodyBase64);
      options.extraData = body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength);
    }
    const response = await client.request(url, options);
    const result = response.result;
    const bytes = result instanceof ArrayBuffer ? new Uint8Array(result)
      : new util.TextEncoder().encodeInto(String(result ?? ''));
    const output: CloudResponse = {
      status: response.responseCode,
      bodyBase64: base64.encodeToStringSync(bytes)
    };
    return JSON.stringify(output);
  } catch (_) {
    // Network errors may embed the URL, including SAS query parameters.
    throw new Error('云端请求失败');
  } finally {
    client.destroy();
  }
}
