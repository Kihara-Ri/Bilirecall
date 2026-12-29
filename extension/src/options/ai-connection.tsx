import type { ComponentChildren } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import {
  MODEL_LIST_TIMEOUT_MS,
  PROVIDER_NAMES,
  fetchModels,
  maskKey,
  parseBaseUrl,
  parseConnection,
  presetBaseUrl,
  providerFor,
  type AiConnection,
  type AiModel,
  type AiProviderId,
  type PresetProvider,
} from '../lib/ai-connection';
import { ProviderMark } from '../lib/icons';
import { sendToBackground } from '../lib/messages';
import { COMMON_VENDORS, groupByVendor, shortModelName, vendorOf, type Vendor } from '../lib/model-vendors';
import { DEFAULT_SETTINGS } from '../lib/types';
import { followPageHeight } from './page-height';
import { ensureOrigin } from './permissions';

/** 有的服务商列出几百个模型，一屏气泡就够了，再多请用搜索。 */
const MODEL_LIMIT = 60;

/** 已保存的地址；从没配置过时默认值里的 OpenAI 地址不算用户的选择。 */
function savedBase(ai: AiConnection): string {
  if (!ai.apiKey && ai.baseUrl === DEFAULT_SETTINGS.ai.baseUrl) return '';
  try {
    return parseBaseUrl(ai.baseUrl);
  } catch {
    return ai.baseUrl;
  }
}

/** 公司标志放在浅色圆底上；没有收录标志的用首字母，颜色由名字固定算出。 */
function Monogram({ vendor }: { vendor: Vendor }) {
  if (COMMON_VENDORS.includes(vendor.key))
    return (
      <span class="monogram logo" aria-hidden="true">
        <img src={`providers/vendor-${vendor.key}.svg`} alt="" />
      </span>
    );
  let hue = 0;
  for (const char of vendor.key) hue = (hue * 31 + char.charCodeAt(0)) % 360;
  return (
    <span class="monogram" style={{ '--hue': String(hue) }} aria-hidden="true">
      {vendor.name.charAt(0).toUpperCase()}
    </span>
  );
}

function Bubble(props: {
  group: string;
  checked: boolean;
  choose: () => void;
  title?: string;
  children: ComponentChildren;
}) {
  return (
    <label class="bubble" title={props.title}>
      <input type="radio" name={props.group} checked={props.checked} onChange={props.choose} />
      {props.children}
    </label>
  );
}

/** 现在保存着哪一个连接；Key 只显示掩码，用来分辨是哪一把。 */
export function AiConnectionStatus({ ai }: { ai: AiConnection }) {
  const base = savedBase(ai);
  const configured = Boolean(ai.apiKey && base && ai.model);
  const vendor = vendorOf({ id: ai.model, name: ai.model });
  return (
    <div class="ai-model">
      <p class="saved-connection" data-configured={String(configured)} role="status">
        当前使用 直连模型 API · {configured ? ai.model : '待配置'}
      </p>
      {configured && (
        <div class="connection-card">
          <Monogram vendor={vendor} />
          <div class="connection-title">
            <strong>{ai.model}</strong>
            <span>
              {vendor.name} 模型 · 经 {PROVIDER_NAMES[providerFor(base) ?? 'custom']}
            </span>
          </div>
          <dl>
            <div>
              <dt>API Key</dt>
              <dd>{maskKey(ai.apiKey)}</dd>
            </div>
            <div>
              <dt>地址</dt>
              <dd>{base}</dd>
            </div>
          </dl>
        </div>
      )}
    </div>
  );
}

/**
 * 模型连接，界面与操作照 Subtext 的设置页：选服务商 → 选模型提供商 → 选模型 → 填 Key → 保存并测试。
 * 与其他设置不同，这里不边改边存：真实请求通过后，地址、Key、模型才一起替换正在使用的配置。
 */
export function AiConnectionForm({
  ai,
  save,
}: {
  ai: AiConnection;
  /** 写入设置，返回是否真的存下了。 */
  save: (connection: AiConnection) => Promise<boolean>;
}) {
  const saved = savedBase(ai);
  const [provider, setProvider] = useState<AiProviderId | undefined>(() => providerFor(saved));
  const [baseUrl, setBaseUrl] = useState(saved);
  const [customModel, setCustomModel] = useState(saved ? ai.model : '');
  const [key, setKey] = useState('');
  const [catalog, setCatalog] = useState<AiModel[]>([]);
  const [chosen, setChosen] = useState('');
  const [openVendor, setOpenVendor] = useState('');
  const [allVendors, setAllVendors] = useState(false);
  const [query, setQuery] = useState('');
  const [listStatus, setListStatus] = useState({ text: '', failed: false });
  const [status, setStatus] = useState<{ text: string; tone: 'ok' | 'error' | 'info' }>({ text: '', tone: 'info' });
  const [busy, setBusy] = useState(false);
  const request = useRef<AbortController | null>(null);
  const frame = useRef<HTMLDivElement>(null);

  function showCatalog(models: AiModel[], selected: string) {
    const model = models.find((item) => item.id === selected);
    const vendors = groupByVendor(models);
    setCatalog(models);
    setChosen(model ? model.id : '');
    // 打开所选模型的那一家；只有一家时不用再点。
    setOpenVendor(model ? vendorOf(model).key : vendors.length === 1 ? vendors[0].key : '');
  }

  async function refreshCatalog(target: PresetProvider, selected: string) {
    request.current?.abort();
    const current = new AbortController();
    request.current = current;
    const timer = setTimeout(() => current.abort(), MODEL_LIST_TIMEOUT_MS);
    setListStatus({ text: '正在加载服务商模型列表…', failed: false });
    let models: AiModel[] = [];
    try {
      models = await fetchModels(target, current.signal);
      // 已经切到别的服务商，迟到的列表不能盖上去。
      if (request.current !== current) return;
      setListStatus({ text: `已加载 ${models.length} 个文本模型。`, failed: false });
    } catch (error) {
      if (request.current !== current) return;
      setListStatus({
        text: current.signal.aborted
          ? '模型列表加载超时，请重试。'
          : error instanceof Error && !(error instanceof TypeError)
            ? error.message
            : '无法连接服务商的模型列表。',
        failed: true,
      });
    } finally {
      clearTimeout(timer);
    }
    // 服务商下架了正在用的模型，或列表没加载出来时，仍要能看到并沿用已保存的那个。
    if (ai.model && saved === presetBaseUrl(target) && !models.some((model) => model.id === ai.model))
      models = [...models, { id: ai.model, name: `${ai.model}（已保存）` }];
    showCatalog(models, selected);
  }

  function selectProvider(next: AiProviderId | undefined, selected: string) {
    request.current?.abort();
    request.current = null;
    setProvider(next);
    setKey('');
    setQuery('');
    setAllVendors(false);
    setListStatus({ text: '', failed: false });
    showCatalog([], '');
    if (next && next !== 'custom') void refreshCatalog(next, selected);
  }

  useEffect(() => {
    selectProvider(providerFor(saved), ai.model);
    return () => {
      request.current?.abort();
      request.current = null;
    };
  }, []);
  useEffect(() => (frame.current ? followPageHeight(frame.current) : undefined), []);

  const currentBase = provider === undefined ? '' : provider === 'custom' ? baseUrl : presetBaseUrl(provider);
  // Key 只跟着原来的地址走：换了地址必须重新填，不能把它发给另一家。
  const keepsKey = (() => {
    try {
      return Boolean(ai.apiKey) && parseBaseUrl(currentBase) === saved;
    } catch {
      return false;
    }
  })();

  async function submit() {
    let connection: AiConnection;
    try {
      connection = parseConnection({
        baseUrl: currentBase,
        model: provider === 'custom' ? customModel : chosen,
        apiKey: key.trim() || (keepsKey ? ai.apiKey : ''),
      });
    } catch (error) {
      setStatus({ text: error instanceof Error ? error.message : String(error), tone: 'error' });
      return;
    }
    setBusy(true);
    try {
      try {
        // 权限弹窗必须由这次点击直接触发，所以放在其他等待之前。
        await ensureOrigin(connection.baseUrl, 'API 地址');
      } catch {
        setStatus({ text: '请授予此 API 地址的访问权限，再保存并测试。', tone: 'error' });
        return;
      }
      setStatus({ text: `正在测试 ${connection.model}…`, tone: 'info' });
      const result = await sendToBackground({ type: 'test-ai', connection });
      if (!result.ok) {
        setStatus({ text: result.error ?? '模型测试失败，请检查网络或 API 接口。', tone: 'error' });
        return;
      }
      if (!(await save(connection))) {
        setStatus({ text: '无法保存 API 配置，请重试。', tone: 'error' });
        return;
      }
      setKey('');
      setStatus({ text: `连接测试通过，已保存 ${connection.model}。`, tone: 'ok' });
    } finally {
      setBusy(false);
    }
  }

  async function clear() {
    setBusy(true);
    const ok = await save({ baseUrl: ai.baseUrl, model: ai.model, apiKey: '' });
    setKey('');
    setStatus(ok ? { text: 'API Key 已清除。', tone: 'ok' } : { text: '无法清除 API Key，请重试。', tone: 'error' });
    setBusy(false);
  }

  const groups = groupByVendor(catalog);
  const long = groups.length > 10;
  const vendors = groups.filter(
    (group) => !long || allVendors || group.key === openVendor || COMMON_VENDORS.includes(group.key),
  );
  const vendor = groups.find((group) => group.key === openVendor);
  const needle = query.trim().toLowerCase();
  const matches = needle
    ? catalog.filter((model) => `${model.name} ${model.id}`.toLowerCase().includes(needle))
    : (vendor?.models ?? []);
  const shown = matches.slice(0, MODEL_LIMIT);
  const chosenMatch = matches.find((model) => model.id === chosen);
  if (chosenMatch && !shown.includes(chosenMatch)) shown.push(chosenMatch);

  const providers: Array<[AiProviderId, ComponentChildren]> = [
    ['opencode-go', <img class="provider-mark" src="providers/provider-opencode.png" width="22" height="22" alt="" />],
    [
      'openrouter',
      <span class="provider-mark">
        <ProviderMark provider="openrouter" size={20} />
      </span>,
    ],
    [
      'custom',
      <span class="provider-mark custom-provider-mark" aria-hidden="true">
        {'</>'}
      </span>,
    ],
  ];

  return (
    <section class="settings-section ai-model model-section" aria-labelledby="ai-connection-heading">
      <div class="height-frame" ref={frame}>
        <div>
          <div class="model-columns">
            <div class="section-intro">
              <h2 id="ai-connection-heading">模型连接</h2>
              <p>选择服务商和模型，再填写对应的 API Key。</p>
            </div>
            <fieldset class="section-content" aria-labelledby="ai-connection-heading" disabled={busy}>
              <fieldset>
                <legend>服务商</legend>
                <div class="provider-choices">
                  {providers.map(([id, mark]) => (
                    <label key={id} class="provider-choice">
                      {mark}
                      <span>{PROVIDER_NAMES[id]}</span>
                      <input
                        type="radio"
                        name="ai-provider"
                        checked={provider === id}
                        onChange={() => {
                          setStatus({ text: '', tone: 'info' });
                          selectProvider(id, id !== 'custom' && presetBaseUrl(id) === saved ? ai.model : '');
                        }}
                      />
                    </label>
                  ))}
                </div>
              </fieldset>
              {provider === 'opencode-go' && (
                <p class="field-note">
                  Go 面向编程助手。
                  <a href="https://opencode.ai/docs/console/go/#where-can-i-use-it" target="_blank" rel="noreferrer">
                    查看使用范围
                  </a>
                </p>
              )}
              {provider && provider !== 'custom' && (
                <div class="field model-fields">
                  {catalog.length > 12 && (
                    <input
                      type="search"
                      autoComplete="off"
                      placeholder="搜索模型名或 ID"
                      aria-label="搜索模型"
                      value={query}
                      onInput={(event) => setQuery(event.currentTarget.value)}
                    />
                  )}
                  {!needle && groups.length > 0 && (
                    <fieldset>
                      <legend>模型提供商</legend>
                      <div class="bubbles vendor-bubbles">
                        {vendors.map((group) => (
                          <Bubble
                            key={group.key}
                            group="ai-vendor"
                            checked={group.key === openVendor}
                            choose={() => setOpenVendor(group.key)}
                          >
                            <Monogram vendor={group} />
                            <span>{group.name}</span>
                          </Bubble>
                        ))}
                      </div>
                      {long && (allVendors || groups.length > vendors.length) && (
                        <button
                          type="button"
                          class="plain-button"
                          aria-expanded={allVendors}
                          onClick={() => setAllVendors(!allVendors)}
                        >
                          {allVendors ? '收起' : `更多 ${groups.length - vendors.length} 家`}
                        </button>
                      )}
                    </fieldset>
                  )}
                  {(needle || vendor) && (
                    <fieldset>
                      <legend>{needle ? '搜索结果' : `${vendor?.name} 模型`}</legend>
                      <div class="bubbles model-bubbles">
                        {shown.map((model) => (
                          <Bubble
                            key={model.id}
                            group="ai-model"
                            title={model.id}
                            checked={model.id === chosen}
                            choose={() => {
                              setChosen(model.id);
                              setOpenVendor(vendorOf(model).key);
                            }}
                          >
                            <span>{needle ? model.name : shortModelName(model)}</span>
                          </Bubble>
                        ))}
                      </div>
                      {(matches.length === 0 || matches.length > shown.length) && (
                        <p class="field-note">
                          {matches.length === 0
                            ? '没有匹配的模型'
                            : `还有 ${matches.length - shown.length} 个，请搜索缩小范围。`}
                        </p>
                      )}
                    </fieldset>
                  )}
                  <div class="catalog-status">
                    <p class="field-note" role="status">
                      {listStatus.text}
                    </p>
                    {listStatus.failed && (
                      <button type="button" class="plain-button" onClick={() => void refreshCatalog(provider, chosen)}>
                        重试加载
                      </button>
                    )}
                  </div>
                </div>
              )}
              {provider === 'custom' && (
                <>
                  <div class="field">
                    <label for="ai-base-url">API 基础地址</label>
                    <input
                      id="ai-base-url"
                      type="url"
                      autoComplete="off"
                      placeholder="https://api.example.com/v1"
                      aria-describedby="ai-base-note"
                      value={baseUrl}
                      onInput={(event) => setBaseUrl(event.currentTarget.value)}
                      onChange={() => setKey('')}
                    />
                    <p id="ai-base-note" class="field-note">
                      填写服务商提供的 HTTPS 基础地址。回环地址可用 HTTP。
                    </p>
                  </div>
                  <div class="field">
                    <label for="ai-custom-model">模型 ID</label>
                    <input
                      id="ai-custom-model"
                      type="text"
                      autoComplete="off"
                      spellcheck={false}
                      placeholder="provider/model-id"
                      value={customModel}
                      onInput={(event) => setCustomModel(event.currentTarget.value)}
                    />
                  </div>
                </>
              )}
              {(provider === 'custom' || chosen) && (
                <div class="section-content">
                  <div class="field">
                    <label for="ai-key">API Key</label>
                    <input
                      id="ai-key"
                      type="password"
                      autoComplete="off"
                      placeholder={keepsKey ? `已保存 ${maskKey(ai.apiKey)}，留空则沿用` : '输入所选服务商的 API Key'}
                      value={key}
                      onInput={(event) => setKey(event.currentTarget.value)}
                    />
                  </div>
                  <div class="form-actions">
                    <button type="button" class="primary" aria-describedby="ai-test-note" onClick={() => void submit()}>
                      保存并测试
                    </button>
                    {keepsKey && (
                      <button type="button" class="plain-button" onClick={() => void clear()}>
                        清除 API Key
                      </button>
                    )}
                  </div>
                  <p id="ai-test-note" class="field-note">
                    连接测试会向所选模型发送一次请求，可能计费。测试通过后才会保存。
                  </p>
                </div>
              )}
            </fieldset>
          </div>
          <p class="settings-feedback" data-tone={status.tone} role="status">
            {status.text}
          </p>
        </div>
      </div>
    </section>
  );
}
