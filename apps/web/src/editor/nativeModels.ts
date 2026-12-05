/** IDs come from the server. Displaying a choice must never change the owner's saved route. */
import { tr } from './theiaLocale.ts';

export const nativeVia = (id?: string | null) => id === 'lmstudio-local' ? 'LM Studio' : id === 'ollama-local' ? 'Ollama' : null;
export const nativeCatalog = (providers?: readonly {id: string}[]) => providers?.some(p => nativeVia(p.id) !== null) === true;
export const nativeIntro = () => tr('Theia의 내장 SDK가 이 컴퓨터의 모델을 직접 호출합니다. 에이전트 CLI, 구독, 로그인, API 키가 필요 없습니다.', 'Theia’s embedded SDK calls the model on this computer directly. No agent CLI, subscription, sign-in or API key is required.');
export const nativeSetup = (id: string) => id === 'lmstudio-local'
  ? tr('LM Studio에서 설정한 모델을 불러오고 로컬 서버를 켠 뒤 다시 확인하세요.', 'Load the configured model in LM Studio, start its local server, then check again.')
  : tr('Ollama에서 설정한 모델을 준비하고 로컬 서버를 켠 뒤 다시 확인하세요.', 'Make the configured model available in Ollama, start its local server, then check again.');
export const mappingHint = (id: string) => tr(`사용할 수 없는 연결: ${id}. 설정 > 에이전트에서 연결을 확인하거나 다른 로컬 모델을 직접 선택하세요.`, `Connection unavailable: ${id}. Check Settings > Agents or explicitly select another local model.`);
export type AgentRuntime = 'senpi' | 'pi';
export type RuntimeInfo = {runtime?: AgentRuntime; modelTransport?: string; metadata?: {runtime?: AgentRuntime; modelTransport?: string}};
export const runtimeOf = (info?: RuntimeInfo | null) => {
  const value = info?.runtime ?? info?.metadata?.runtime;
  return value === 'senpi' ? 'Senpi' : value === 'pi' ? 'Pi' : null;
};
