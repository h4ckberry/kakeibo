// LINE MINI App front end. All text is inserted with textContent (never as
// HTML) so values read from receipts cannot inject markup.

const LIFF_ID = document.currentScript?.dataset.liffId ?? '';
const main = document.getElementById('main');
const tabs = document.getElementById('tabs');
const userSelect = document.getElementById('user-select');

const state = { tab: 'home', user: '', dashboard: null };

const yen = (value) => `¥${Math.round(value).toLocaleString('ja-JP')}`;
const monthLabel = (month) => `${Number(month.slice(5, 7))}月`;
const dateTime = (iso) =>
  new Intl.DateTimeFormat('ja-JP', {
    timeZone: 'Asia/Tokyo',
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date(iso));

function h(tag, attrs = {}, ...children) {
  const element = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (key === 'class') element.className = value;
    else if (key === 'href') element.href = value;
    else element.setAttribute(key, value);
  }
  for (const child of children.flat()) {
    if (child === null || child === undefined || child === false) continue;
    element.append(child instanceof Node ? child : String(child));
  }
  return element;
}

function render(...nodes) {
  main.replaceChildren(...nodes);
}

function message(text, detail) {
  render(h('div', { class: 'card' }, h('p', {}, text), detail ?? null));
}

async function api(path) {
  const token = liff.getIDToken();
  const response = await fetch(path, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (response.status === 401) {
    // The ID token expired; log in again to get a fresh one.
    liff.logout();
    liff.login({ redirectUri: location.href });
    throw new Error('re-login');
  }
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

function bars(items, max, currentKey) {
  return h(
    'div',
    { class: 'bars' },
    items.map((item) =>
      h(
        'div',
        { class: 'bar-row' },
        h('span', {}, item.label),
        h(
          'div',
          { class: 'bar-track' },
          h('div', {
            class: `bar-fill${item.key === currentKey ? ' current' : ''}`,
            style: `width:${max > 0 ? Math.max(0, (item.value / max) * 100) : 0}%`,
          }),
        ),
        h('span', { class: 'num-cell' }, item.text),
      ),
    ),
  );
}

function runCard(run) {
  const status =
    run.outcome === 'failed'
      ? h('span', { class: 'error' }, '失敗')
      : run.reviewed > 0
        ? h('span', { class: 'warn' }, `要確認 ${run.reviewed}件`)
        : h('span', { class: 'ok' }, '完了');
  return h(
    'div',
    { class: 'review-item' },
    h(
      'div',
      { class: 'row' },
      h('strong', {}, dateTime(run.startedAt)),
      status,
    ),
    h('div', { class: 'muted' }, `${run.found}ファイル → ${run.appended}行`),
    run.failure ? h('div', { class: 'error reason' }, run.failure) : null,
    run.files.map((file) =>
      h(
        'div',
        { class: 'reason muted' },
        `・${file.fileName}（${file.pageCount}ページ・${file.appendedRows}行・${yen(file.amount)}）`,
        file.reviewPages.length > 0
          ? ` 要確認 p${file.reviewPages.join(', p')}`
          : '',
        file.status === 'left_in_inbox' ? ' ※inbox に残しています' : '',
      ),
    ),
  );
}

function homeView(d) {
  const thisMonth = d.months.at(-1);
  const lastMonth = d.months.at(-2);
  const diff = thisMonth && lastMonth ? thisMonth.amount - lastMonth.amount : 0;
  return [
    h(
      'section',
      { class: 'card' },
      h(
        'div',
        { class: 'muted' },
        `${monthLabel(d.currentMonth)}の支出（取り込み済み分）`,
      ),
      h('div', { class: 'big' }, yen(thisMonth?.amount ?? 0)),
      lastMonth
        ? h(
            'div',
            { class: 'muted' },
            `先月 ${yen(lastMonth.amount)}（${diff >= 0 ? '+' : ''}${yen(diff).replace('¥-', '-¥')}）`,
          )
        : null,
    ),
    h(
      'section',
      { class: 'card stats' },
      h(
        'div',
        {},
        h('div', { class: 'num' }, d.inboxWaiting ?? '-'),
        h('div', { class: 'muted' }, '未処理'),
      ),
      h(
        'div',
        {},
        h(
          'div',
          { class: `num${d.reviewCount > 0 ? ' warn' : ''}` },
          d.reviewCount,
        ),
        h('div', { class: 'muted' }, '要確認'),
      ),
      h(
        'div',
        {},
        h('div', { class: 'num' }, thisMonth?.receipts ?? 0),
        h('div', { class: 'muted' }, '今月のレシート'),
      ),
    ),
    h(
      'section',
      { class: 'card' },
      h('h2', {}, '最近の取り込み'),
      d.lastRunAt
        ? h('div', { class: 'muted' }, `最終実行 ${dateTime(d.lastRunAt)}`)
        : h('div', { class: 'muted' }, 'まだ実行履歴がありません'),
      d.runs.length > 0
        ? d.runs.map(runCard)
        : h('p', { class: 'muted' }, '最近はレシートの取り込みがありません'),
    ),
  ];
}

function reviewView(d) {
  if (d.reviews.length === 0) {
    return [
      h(
        'section',
        { class: 'card' },
        h('p', {}, '要確認のレシートはありません'),
      ),
    ];
  }
  return [
    h(
      'section',
      { class: 'card' },
      h('h2', {}, `要確認 ${d.reviewCount}件`),
      h(
        'p',
        { class: 'muted' },
        '家計簿には書き込まれていません。撮り直して inbox に入れるか、シートに手で入力してください。',
      ),
      d.reviews.map((item) =>
        h(
          'div',
          { class: 'review-item' },
          h(
            'div',
            { class: 'row' },
            h('strong', {}, item.storeName || '（店舗名不明）'),
            h('span', { class: 'muted' }, item.date),
          ),
          h('div', { class: 'reason warn' }, item.reason),
          h(
            'div',
            { class: 'reason muted' },
            item.url
              ? h(
                  'a',
                  { href: item.url, target: '_blank', rel: 'noopener' },
                  `${item.fileName}${item.page ? ` p${item.page}` : ''}`,
                )
              : item.fileName,
          ),
        ),
      ),
    ),
  ];
}

function ingestView(d) {
  const max = Math.max(...d.months.map((m) => m.receipts));
  return [
    h(
      'section',
      { class: 'card' },
      h('h2', {}, '月ごとの取り込み状況'),
      h(
        'p',
        { class: 'muted' },
        'レシートの日付ごとに数えています。少ない月は取り込み漏れがないか確認してください。',
      ),
      bars(
        d.months.map((m) => ({
          key: m.month,
          label: monthLabel(m.month),
          value: m.receipts,
          text: `${m.receipts}枚・${m.rows}行`,
        })),
        max,
        d.currentMonth,
      ),
    ),
    h(
      'section',
      { class: 'card' },
      h('h2', {}, '未処理'),
      h(
        'p',
        {},
        d.inboxWaiting === null
          ? '確認できませんでした'
          : `inbox に ${d.inboxWaiting} ファイル（毎日 1:00 に処理）`,
      ),
    ),
  ];
}

function categoryCard(title, items) {
  const max = Math.max(0, ...items.map((item) => item.amount));
  return h(
    'section',
    { class: 'card' },
    h('h2', {}, title),
    items.length > 0
      ? bars(
          items.map((item) => ({
            key: item.name,
            label: item.name,
            value: item.amount,
            text: yen(item.amount),
          })),
          max,
        )
      : h('p', { class: 'muted' }, 'データがありません'),
  );
}

function spendView(d) {
  const max = Math.max(...d.months.map((m) => m.amount));
  return [
    h(
      'section',
      { class: 'card' },
      h('h2', {}, '月別の支出'),
      bars(
        d.months.map((m) => ({
          key: m.month,
          label: monthLabel(m.month),
          value: m.amount,
          text: yen(m.amount),
        })),
        max,
        d.currentMonth,
      ),
    ),
    categoryCard(
      `${monthLabel(d.categories.month)}の大項目別`,
      d.categories.current,
    ),
    categoryCard(
      `${monthLabel(d.categories.previousMonth)}の大項目別`,
      d.categories.previous,
    ),
  ];
}

const VIEWS = {
  home: homeView,
  review: reviewView,
  ingest: ingestView,
  spend: spendView,
};

function show() {
  for (const button of tabs.querySelectorAll('button')) {
    button.classList.toggle('active', button.dataset.tab === state.tab);
  }
  if (state.dashboard) render(...VIEWS[state.tab](state.dashboard));
}

async function loadDashboard() {
  message('読み込み中…');
  try {
    state.dashboard = await api(
      `/api/dashboard?user=${encodeURIComponent(state.user)}`,
    );
    show();
  } catch (error) {
    if (error.message !== 're-login')
      message('読み込みに失敗しました。時間をおいて開き直してください。');
  }
}

async function start() {
  await liff.init({ liffId: LIFF_ID, withLoginOnExternalBrowser: true });
  if (!liff.isLoggedIn()) {
    liff.login({ redirectUri: location.href });
    return;
  }

  const me = await api('/api/me');
  if (me.users.length === 0) {
    message(
      'まだ家計簿が登録されていません。次の ID を管理者に伝えてください。',
      h('p', {}, h('code', {}, me.lineUserId)),
    );
    return;
  }

  // Rich menu buttons open e.g. https://miniapp.line.me/<LIFF ID>?tab=review
  // (LIFF forwards the query string once init has finished).
  const requestedTab = new URLSearchParams(location.search).get('tab');
  if (requestedTab && Object.hasOwn(VIEWS, requestedTab)) {
    state.tab = requestedTab;
  }

  state.user = me.users[0];
  if (me.users.length > 1) {
    userSelect.replaceChildren(
      ...me.users.map((id) => h('option', { value: id }, id)),
    );
    userSelect.hidden = false;
    userSelect.addEventListener('change', () => {
      state.user = userSelect.value;
      loadDashboard();
    });
  }
  tabs.hidden = false;
  tabs.addEventListener('click', (event) => {
    const tab = event.target.closest('button')?.dataset.tab;
    if (tab) {
      state.tab = tab;
      show();
    }
  });
  await loadDashboard();
}

start().catch((error) => {
  if (error.message !== 're-login')
    message(
      '起動に失敗しました。',
      h('p', { class: 'muted' }, String(error.message ?? error)),
    );
});
