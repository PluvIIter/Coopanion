/** Package entry: default export is the standalone `WorldDefinition`. */
import { webSearchWorldDefinition } from './world.ts';

export default webSearchWorldDefinition();

export {
  WEB_FETCH_TOOL_DECL,
  WEB_SEARCH_TOOL_DECL,
  WEB_SEARCH_TOOL_DECLS,
  WEB_SEARCH_WORLD_ID,
  WebSearchWorld,
  defaultWebSearchConfig,
  isPublicHttpUrl,
  isPublicIpAddress,
  resolveAndValidatePublicHost,
  webSearchWorldDefinition,
  type DeepSeekSearchMode,
  type DnsLookupFn,
  type ProviderCredentialSnapshot,
  type WebSearchConfig,
  type WebSearchConfigPatch,
  type WebSearchEngine,
  type WebSearchStatusView,
  type WebSearchWorldAssembly,
} from './world.ts';
export { WEB_SEARCH_TEXT, type WebSearchText } from './webui/strings.ts';
