import { useEffect, useRef, useState } from 'preact/hooks';
import {
  AI_PROVIDERS,
  fetchModels,
  parseBaseUrl,
  parseConnection,
  providerFor,
  trimBase,
  type AiConnection,
  type AiModel,
  type AiProvider,
} from '../lib/ai-connection';
import { providerLabel } from '../lib/ai';
import { ProviderMark } from '../lib/icons';
import { sendToBackground } from '../lib/messages';
import { ensureOrigin } from './permissions';

/** 超过这么多个模型才值得给一个搜索框。 */
const SEARCH_ABOVE = 20;

/**
 * 模型连接。与其他设置不同，这里不边改边存：地址、密钥、模型要配套才有用，
 * 所以改动先留在表单里，真实请求通过后才一起替换正在使用的配置。
 */
export function AiConnectionForm({
  ai,
  save,
  notify,
}: {
  ai: AiConnection;
  save: (connection: AiConnection) => void;
  notify: (text: string, error?: boolean) => void;
}) {
  const configured = Boolean(ai.apiKey && ai.baseUrl && ai.model);
  const [editing, setEditing] = useState(!configured);
  const [provider, setProvider] = useState<AiProvider>(() => providerFor(ai.baseUrl));
  const [baseUrl, setBaseUrl] = useState(ai.baseUrl);
  /** 新输入的密钥；已保存的不回显，留空表示沿用。 */
  const [key, setKey] = useState('');
  const [model, setModel] = useState(configured ? ai.model : '');
  const [models, setModels] = useState<AiModel[]>([]);
  const [query, setQuery] = useState('');
  const [manual, setManual] = useState(false);
  const [listStatus, setListStatus] = useState<{ text: string; failed?: boolean }>({ text: '' });
  const [status, setStatus] = useState<{ text: string; tone: '' | 'error' }>({ text: '', tone: '' });
  const [busy, setBusy] = useState(false);
  /** 切换服务商后，上一家迟到的列表不能盖到这一家上。 */
  const request = useRef(0);

  const custom = provider.id === 'custom';
  const currentBase = custom ? baseUrl : provider.id === providerFor(ai.baseUrl).id ? ai.baseUrl : provider.baseUrl;
  // 密钥只跟着原来的地址走，换了地址必须重新填，不能把它发给另一家。
  const keepsKey = Boolean(ai.apiKey) && trimBase(currentBase) === trimBase(ai.baseUrl);
  const effectiveKey = key.trim() || (keepsKey ? ai.apiKey : '');

  async function loadModels(target: AiProvider, base: string, apiKey: string, ask = false) {
    const id = ++request.current;
    setListStatus({ text: '正在加载模型列表…' });
    try {
      // 自定义地址不一定允许跨域读取，先拿到这个域名的权限；要弹窗，所以只在点击时做。
      if (ask) await ensureOrigin(parseBaseUrl(base), '服务地址');
      const found = await fetchModels(base, apiKey);
      if (id !== request.current) return;
      setModels(found);
      setManual(false);
      setListStatus({ text: `共 ${found.length} 个文本模型` });
    } catch (error) {
      if (id !== request.current) return;
      setModels([]);
      // 列表只是帮忙选，读不到也能手动填。
      setListStatus({ text: `${error instanceof Error ? error.message : '模型列表没有加载'}，可以直接填写模型 ID`, failed: true });
    }
  }

  // 打开表单时自动加载：公开列表直接读，需要密钥的只在已经有密钥时读。
  useEffect(() => {
    if (editing && !custom && (provider.publicModels || effectiveKey)) void loadModels(provider, currentBase, effectiveKey);
    return () => {
      request.current += 1;
    };
  }, [editing, provider.id]);

  function choose(next: AiProvider) {
    setProvider(next);
    setKey('');
    setModels([]);
    setQuery('');
    setManual(false);
    setListStatus({ text: '' });
    setStatus({ text: '', tone: '' });
    const same = configured && next.id === providerFor(ai.baseUrl).id;
    setModel(same ? ai.model : '');
    setBaseUrl(next.id === 'custom' && same ? ai.baseUrl : '');
  }

  function edit() {
    choose(providerFor(ai.baseUrl));
    setEditing(true);
  }

  async function test(connection: AiConnection): Promise<boolean> {
    setBusy(true);
    try {
      await ensureOrigin(connection.baseUrl, '服务地址');
      setStatus({ text: `正在测试 ${connection.model}…`, tone: '' });
      const result = await sendToBackground({ type: 'test-ai', connection });
      if (!result.ok) throw new Error(result.error ?? '连接失败');
      setStatus({ text: '', tone: '' });
      return true;
    } catch (error) {
      setStatus({ text: error instanceof Error ? error.message : '连接失败', tone: 'error' });
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function submit() {
    let connection: AiConnection;
    try {
      connection = parseConnection({ baseUrl: currentBase, apiKey: effectiveKey, model });
    } catch (error) {
      setStatus({ text: error instanceof Error ? error.message : '配置不完整', tone: 'error' });
      return;
    }
    if (!(await test(connection))) return;
    save(connection);
    setKey('');
    setEditing(false);
    notify('连接测试通过，已启用新配置');
  }

  const feedback = status.text && (
    <p class={status.tone === 'error' ? 'inline-error' : 'quiet'} role="status">
      {status.text}
    </p>
  );

  if (!editing)
    return (
      <div class="ai-connection">
        <div class="ai-current">
          <ProviderMark provider={ai.baseUrl} size={20} />
          <div>
            <strong>{providerLabel(ai.baseUrl)}</strong>
            <span>{ai.model}</span>
          </div>
          <button disabled={busy} onClick={() => void test(ai).then((ok) => ok && notify('连接正常'))}>
            {busy ? '测试中…' : '测试连接'}
          </button>
          <button disabled={busy} onClick={edit}>
            更换
          </button>
        </div>
        {feedback}
      </div>
    );

  const needle = query.trim().toLowerCase();
  const options = models.filter((item) => item.id === model || `${item.name} ${item.id}`.toLowerCase().includes(needle));
  // 服务商下架了正在用的模型时仍要列出来，否则打开表单就等于悄悄清空了选择。
  if (model && !models.some((item) => item.id === model)) options.unshift({ id: model, name: `${model}（列表里没有）` });
  const picking = models.length > 0 && !manual;
  return (
    <form
      class="ai-connection"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <fieldset disabled={busy}>
        <fieldset class="provider-choices">
          <legend>服务商</legend>
          {AI_PROVIDERS.map((item) => (
            <label key={item.id} class="provider-choice">
              <input type="radio" name="ai-provider" checked={provider.id === item.id} onChange={() => choose(item)} />
              <ProviderMark provider={item.baseUrl} size={20} />
              <span>{item.name}</span>
            </label>
          ))}
        </fieldset>
        {provider.note && <p class="quiet">{provider.note}</p>}
        {custom && (
          <label class="setting-field">
            <span>服务地址</span>
            <input
              type="url"
              value={baseUrl}
              placeholder="https://api.example.com/v1"
              autoComplete="off"
              spellcheck={false}
              onInput={(event) => {
                setBaseUrl(event.currentTarget.value);
                setModels([]);
                setListStatus({ text: '' });
              }}
            />
            <small>兼容 OpenAI 接口的地址，通常以 /v1 结尾。本机服务可用 http://localhost。</small>
          </label>
        )}
        <label class="setting-field">
          <span>API 密钥</span>
          <input
            type="password"
            value={key}
            placeholder={keepsKey ? '已保存，留空则继续使用' : custom ? '本机服务可以留空' : `填写 ${provider.name} 的密钥`}
            autoComplete="off"
            spellcheck={false}
            onInput={(event) => setKey(event.currentTarget.value)}
            onChange={(event) => {
              const typed = event.currentTarget.value.trim();
              if (typed && !custom && !provider.publicModels) void loadModels(provider, currentBase, typed);
            }}
          />
        </label>
        <div class="setting-field">
          <label for="ai-model">模型</label>
          {picking && models.length > SEARCH_ABOVE && (
            <input
              type="search"
              aria-label="搜索模型"
              placeholder="搜索模型"
              value={query}
              onInput={(event) => setQuery(event.currentTarget.value)}
              onKeyDown={(event) => event.key === 'Enter' && event.preventDefault()}
            />
          )}
          {picking ? (
            <select id="ai-model" value={model} onChange={(event) => setModel(event.currentTarget.value)}>
              <option value="">{options.length ? '选择模型' : '没有匹配的模型'}</option>
              {options.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name}
                </option>
              ))}
            </select>
          ) : (
            <input
              id="ai-model"
              type="text"
              value={model}
              placeholder="模型 ID"
              autoComplete="off"
              spellcheck={false}
              onInput={(event) => setModel(event.currentTarget.value)}
            />
          )}
          <div class="ai-list-status">
            <small role="status">
              {listStatus.text || (custom ? '可以直接填写，也可以从服务读取。' : provider.publicModels || effectiveKey ? '' : '填好密钥后自动加载模型列表。')}
            </small>
            {!picking && models.length === 0 && (custom ? Boolean(baseUrl.trim()) : listStatus.failed) && (
              <button type="button" class="text-button" onClick={() => void loadModels(provider, currentBase, effectiveKey, true)}>
                {listStatus.failed ? '重试' : '读取模型列表'}
              </button>
            )}
            {models.length > 0 && (
              <button type="button" class="text-button" onClick={() => setManual(!manual)}>
                {manual ? '从列表选择' : '手动填写'}
              </button>
            )}
          </div>
        </div>
        {feedback}
        <div class="settings-actions">
          <button type="submit" class="primary">
            {busy ? '测试中…' : '测试并保存'}
          </button>
          {configured && (
            <button type="button" onClick={() => setEditing(false)}>
              取消
            </button>
          )}
          {configured && (
            <button
              type="button"
              class="text-button"
              onClick={() => {
                save({ ...ai, apiKey: '' });
                setKey('');
                notify('已清除密钥，摘要暂停生成');
              }}
            >
              清除已保存的密钥
            </button>
          )}
        </div>
        <p class="quiet">测试会向所选模型发送一次很短的请求，可能产生少量费用。通过后才会保存。</p>
      </fieldset>
    </form>
  );
}
