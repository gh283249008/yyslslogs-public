export const REPORT_SCHEMA_VERSION = 1;
export function assertApiVersion(version) {
  if (String(version) !== String(REPORT_SCHEMA_VERSION)) throw Error('分析器接口版本不匹配，请刷新页面。');
}
// Gate successful payloads only. Proxy/auth failures may have no application
// headers at all; reporting those as schema mismatches hides the real failure.
export async function readApiResponse(response) {
  const jsonType = /\bapplication\/(?:[\w.-]+\+)?json\b/i.test(response.headers.get('content-type') || '');
  if (!response.ok) {
    const data = jsonType ? await response.json().catch(() => null) : null;
    const message = typeof data?.error === 'string' && data.error ? data.error :
      response.status === 401 ? '登录已失效，请重新登录。' :
      [502, 503, 504].includes(response.status) ? '分析服务暂时不可用，请稍后重试。' : '请求失败，请稍后重试。';
    throw Error(`${message}（HTTP ${response.status}）`);
  }
  if (!jsonType) throw Error('分析服务返回了非 JSON 响应，请刷新页面或稍后重试。');
  const version = response.headers.get('x-yysls-api-version');
  if (version === null) throw Error('分析服务响应缺少版本信息，请刷新页面或稍后重试。');
  assertApiVersion(version);
  try { return await response.json(); }
  catch { throw Error('分析服务响应不完整，请重试。'); }
}
export function captureIdentity(manifest = {}) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) throw Error('invalid_capture_manifest');
  if (manifest.schemaVersion !== undefined && manifest.schemaVersion !== 1) throw Error('unsupported_capture_schema');
  return {
    schemaVersion: REPORT_SCHEMA_VERSION,
    sourceSchemaVersion: manifest.schemaVersion ?? null,
    clientBuildSha256: manifest.clientBuildSha256 ?? manifest.propertySchemaProfile?.clientBuildSha256 ?? null,
    propertySchemaSha256: manifest.propertySchemaProfile?.sha256 ?? null,
    historicalManifestMissing: manifest.schemaVersion === undefined,
  };
}
