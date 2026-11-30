import { common } from '@kit.AbilityKit';

const OHIF_ORIGIN: string = 'https://carejournal-ohif.invalid/';
const MIME_TYPES: Map<string, string> = new Map([
  ['html', 'text/html'],
  ['js', 'text/javascript'],
  ['css', 'text/css'],
  ['wasm', 'application/wasm'],
  ['json', 'application/json'],
  ['svg', 'image/svg+xml'],
  ['png', 'image/png'],
  ['ico', 'image/x-icon'],
  ['woff2', 'font/woff2']
]);

export function interceptOhifAsset(context: common.UIAbilityContext, request: WebResourceRequest): WebResourceResponse | null {
  const url = request.getRequestUrl();
  if (!url.startsWith(OHIF_ORIGIN)) {
    return null;
  }
  const path = url.slice(OHIF_ORIGIN.length).split(/[?#]/)[0];
  const response = new WebResourceResponse();
  response.setResponseEncoding('utf-8');
  // Serve only the packaged viewer, never an arbitrary rawfile path.
  if (request.getRequestMethod() === 'GET' && /^[a-zA-Z0-9._/-]+$/.test(path) &&
    path.split('/').every((part: string) => !!part && part !== '.' && part !== '..')) {
    try {
      const bytes = context.resourceManager.getRawFileContentSync(`www/ohif/${path}`);
      response.setResponseData(bytes.buffer);
      response.setResponseMimeType(MIME_TYPES.get(path.split('.').pop() ?? '') ?? 'application/octet-stream');
      response.setResponseCode(200);
      response.setReasonMessage('OK');
      return response;
    } catch (error) {
      console.warn('[OHIF] Missing packaged viewer resource');
    }
  }
  response.setResponseData('');
  response.setResponseMimeType('text/plain');
  response.setResponseCode(404);
  response.setReasonMessage('Not Found');
  return response;
}
