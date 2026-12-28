const element = (id) => document.getElementById(id)
const entry = element('entry')
const workspace = element('workspace')
const login = element('login')
const filters = element('filters')
const leave = element('leave')
const demo = element('demo')
const next = element('next')
const list = element('records')
const loginError = element('login-error')
const queryError = element('query-error')
const status = element('query-status')
const sessionLabel = element('session-label')
let mode
let token
let request
let cursor
let appliedFilters

const examples = [
  ['2026-11-18', '腰椎磁共振', '磁共振（MRI）', '海棠示例医院', '影像科', 'MRI', 36, true, '腰椎'],
  ['2026-11-11', '血常规', '血常规', '海棠示例医院', '检验科', '', 1, false, '血红蛋白 HGB 白细胞 WBC'],
  ['2026-10-24', '胸部 CT 平扫', 'CT 检查', '青禾示例医院', '影像科', 'CT', 24, true, '胸部'],
  ['2026-10-08', '甲状腺彩超', '超声检查', '青禾示例医院', '超声科', 'US', 1, false, '甲状腺'],
  ['2026-09-16', '膝关节磁共振', '磁共振（MRI）', '青禾示例医院', '影像科', 'MRI', 28, true, '膝关节'],
  ['2026-08-03', '肝功能检查', '肝功能检查', '海棠示例医院', '检验科', '', 0, false, 'ALT AST 转氨酶'],
  ['2026-07-26', '胸部 X 线', 'X 线检查', '青禾示例医院', '影像科', 'XR', 1, false, '胸片'],
].map(([sampleDate, reportType, normalizedReportType, hospital, department, modality, attachmentCount, hasDicom, indicators]) => ({
  sampleDate, reportType, normalizedReportType, hospital, department, modality, attachmentCount, hasDicom, indicators,
}))

function message(target, text = '') {
  target.textContent = text
  target.hidden = !text
}

async function post(path, body, signal) {
  const response = await fetch(`/api/v1/${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
    signal,
    redirect: 'error',
    cache: 'no-store',
  })
  const json = await response.json().catch(() => null)
  if (!response.ok || !json) {
    const error = new Error(json?.error || '服务器暂时不可用，请稍后重试。')
    error.status = response.status
    throw error
  }
  return { status: response.status, json }
}

function signOut(focus = true) {
  request?.abort()
  request = undefined
  token = undefined
  mode = undefined
  cursor = undefined
  appliedFilters = undefined
  list.replaceChildren()
  login.reset()
  filters.reset()
  entry.hidden = false
  workspace.hidden = true
  leave.hidden = true
  sessionLabel.textContent = '个人云档案'
  if (focus) login.elements.username.focus()
}

function enter(nextMode) {
  mode = nextMode
  message(loginError)
  entry.hidden = true
  workspace.hidden = false
  leave.hidden = false
  leave.textContent = mode === 'demo' ? '退出演示' : '退出登录'
  sessionLabel.textContent = mode === 'demo' ? '演示数据' : '已登录'
  filters.elements.keyword.focus()
  void runQuery()
}

login.addEventListener('submit', async (event) => {
  event.preventDefault()
  if (request) return
  message(loginError)
  const controller = new AbortController()
  request = controller
  const submit = login.querySelector('button')
  submit.disabled = demo.disabled = true
  submit.textContent = '正在登录…'
  try {
    const credentials = Object.fromEntries(new FormData(login))
    login.elements.password.value = ''
    const { json } = await post('login', credentials, controller.signal)
    if (request !== controller) return
    if (typeof json.token !== 'string') throw new Error('服务器未返回登录凭据。')
    token = json.token
    enter('private')
  } catch (error) {
    if (!controller.signal.aborted) message(loginError, error.message || '无法连接个人服务器。')
  } finally {
    if (request === controller) request = undefined
    submit.disabled = demo.disabled = false
    submit.textContent = '登录'
  }
})

demo.addEventListener('click', () => {
  login.reset()
  enter('demo')
})
leave.addEventListener('click', () => signOut())
window.addEventListener('pagehide', () => signOut(false))
filters.addEventListener('submit', (event) => {
  event.preventDefault()
  void runQuery()
})
filters.addEventListener('reset', () => { queueMicrotask(() => { if (mode) void runQuery() }) })
next.addEventListener('click', () => { if (cursor) void runQuery(true) })

function readFilters() {
  return Object.fromEntries([...new FormData(filters)]
    .map(([key, value]) => [key, value.trim()])
    .filter(([, value]) => value)
    .map(([key, value]) => [key, key === 'hasAttachment' || key === 'hasDicom' ? value === 'true' : value]))
}

const normalized = (text) => text.normalize('NFKC').trim().toLowerCase()

function demoQuery(query) {
  const matched = examples.filter((item) => {
    if (query.from && item.sampleDate < query.from || query.to && item.sampleDate > query.to) return false
    if (query.modality && item.modality !== query.modality) return false
    if (query.hospital && normalized(item.hospital) !== normalized(query.hospital)) return false
    if (query.department && normalized(item.department) !== normalized(query.department)) return false
    if (query.type && ![item.reportType, item.normalizedReportType].map(normalized).includes(normalized(query.type))) return false
    if (query.hasAttachment !== undefined && (item.attachmentCount > 0) !== query.hasAttachment) return false
    if (query.hasDicom !== undefined && item.hasDicom !== query.hasDicom) return false
    const haystack = normalized([item.reportType, item.normalizedReportType, item.hospital, item.department, item.modality, item.indicators].join(' '))
    return !query.keyword || normalized(query.keyword).split(/\s+/).every((term) => haystack.includes(term))
  })
  const offset = Number(query.cursor ?? 0)
  const end = offset + 5
  return { status: 200, json: { records: matched.slice(offset, end), nextCursor: end < matched.length ? String(end) : null } }
}

function renderRow(record) {
  const li = document.createElement('li')
  li.className = 'record'
  const date = document.createElement('time')
  date.textContent = record.sampleDate || '日期未记录'
  if (record.sampleDate) date.dateTime = record.sampleDate
  const description = document.createElement('div')
  const title = document.createElement('strong')
  title.textContent = record.examTitle || record.reportType || record.normalizedReportType || '未命名检查'
  const meta = document.createElement('p')
  meta.className = 'metadata'
  const region = record.bodyRegion === 'head' ? '头颅' : record.bodyRegion === 'spine' ? '脊柱' : record.bodyRegion
  meta.textContent = [record.hospital || '医院未记录', record.department, region, `${record.attachmentCount} 个附件`].filter(Boolean).join(' / ')
  description.append(title, meta)
  li.append(date, description)
  if (record.modality || record.hasDicom) {
    const format = document.createElement('span')
    format.className = 'format'
    format.textContent = [record.modality, record.hasDicom ? 'DICOM' : ''].filter(Boolean).join(' / ')
    li.append(format)
  }
  return li
}

async function runQuery(append = false) {
  request?.abort()
  const controller = new AbortController()
  request = controller
  message(queryError)
  if (!append) {
    appliedFilters = readFilters()
    cursor = undefined
    list.replaceChildren()
  }
  next.hidden = true
  status.textContent = '正在查询检查记录…'
  const query = { ...appliedFilters, limit: 25, ...(append ? { cursor } : {}) }
  try {
    if (query.from && query.to && query.from > query.to) throw new Error('起始日期不能晚于结束日期。')
    let response
    do {
      response = mode === 'demo' ? demoQuery(query) : await post('records/query', query, controller.signal)
      if (request !== controller) return
      if (response.status === 202) {
        status.textContent = `正在整理云端索引：已处理至同步日志 ${response.json.indexedThrough} / ${response.json.journalThrough}。`
        await new Promise((resolve) => setTimeout(resolve, 750))
      }
    } while (response.status === 202 && request === controller)
    if (request !== controller) return
    const { records, nextCursor } = response.json
    list.append(...records.map(renderRow))
    cursor = nextCursor
    next.hidden = !cursor
    status.textContent = list.childElementCount
      ? `已显示 ${list.childElementCount} 条记录。`
      : cursor ? '当前页未找到匹配记录，仍可继续查找。' : '没有符合条件的记录，请调整筛选条件。'
  } catch (error) {
    if (controller.signal.aborted) return
    status.textContent = ''
    if (error.status === 401) {
      signOut()
      message(loginError, '登录已过期，请重新登录。')
    } else {
      next.hidden = !cursor
      message(queryError, error.message || '查询失败，请重试。')
    }
  } finally {
    if (request === controller) request = undefined
  }
}
