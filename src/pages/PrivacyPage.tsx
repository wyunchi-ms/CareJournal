import { ArrowLeft, CloudUpload, Database, HeartHandshake, LockKeyhole, Network, ShieldCheck, Trash2 } from 'lucide-react'

export function PrivacyPage() {
  return (
    <article className="privacy-page">
      <header className="privacy-page-header">
        <a className="button ghost privacy-back-link" href="#/settings">
          <ArrowLeft aria-hidden="true" />
          返回设置
        </a>
        <div>
          <span>更新日期：2026年8月4日</span>
          <h1>隐私说明</h1>
          <p>CareJournal 是个人维护的公益开源工具，不提供账号、广告或开发者运营的云端服务。</p>
        </div>
      </header>

      <section className="privacy-hero card">
        <span className="privacy-hero-icon"><ShieldCheck aria-hidden="true" /></span>
        <div>
          <h2>你的数据由你掌控</h2>
          <p>病程、检查、报销素材和配置默认保存在当前设备。项目维护者无法查看、恢复或远程删除这些数据。</p>
        </div>
      </section>

      <div className="privacy-section-grid">
        <section className="privacy-section card">
          <div className="privacy-section-heading"><Database aria-hidden="true" /><h2>本地保存</h2></div>
          <p>事件、检查结果、图片、PDF、报销材料和已保存图表均保存在本机。项目没有账号系统，也未集成广告、行为统计或崩溃上报服务。</p>
        </section>

        <section className="privacy-section card">
          <div className="privacy-section-heading"><CloudUpload aria-hidden="true" /><h2>LLM 与 OCR</h2></div>
          <p>只有你主动导入并执行识别时，应用才会连接你自行选择的 LLM 服务商。未开启本地脱敏时，图片识别会发送原图；PDF 会先在本机提取文字，再发送提取结果。</p>
          <p>开启 PaddleOCR 本地脱敏后，图片或 PDF 会先在本机提取文字，并尝试删除姓名、病案号、住院号、身份证号和电话等信息，仅将处理后的文字发送给 LLM。自动识别与脱敏可能存在遗漏。</p>
          <p>API Key 只保存在当前设备且不进入局域网同步。数据的处理区域、保留期限和安全措施由你选择的 LLM 服务商及其配置决定。</p>
          <p>你可以主动导出未加密的 ZIP 完整备份，其中包含结构化记录和原始图片/PDF，但不包含 LLM API Key。备份可能含有敏感医疗资料，请只保存在可信位置。</p>
        </section>

        <section className="privacy-section card">
          <div className="privacy-section-heading"><Network aria-hidden="true" /><h2>局域网同步</h2></div>
          <p>局域网同步只在你主动开启、选择设备并确认后发生，不经过项目维护者的服务器。当前同步数据没有额外的应用层加密，请只在可信 Wi-Fi 下使用；iOS 使用 Bonjour 在应用保持前台时发现并同步设备。LLM 配置和 OCR 队列不会同步。</p>
        </section>

        <section className="privacy-section card">
          <div className="privacy-section-heading"><LockKeyhole aria-hidden="true" /><h2>设备权限</h2></div>
          <p>相机仅用于拍照导入，文件权限用于选择与预览报告，本地网络仅用于主动开启的局域网同步。</p>
        </section>

        <section className="privacy-section card">
          <div className="privacy-section-heading"><Trash2 aria-hidden="true" /><h2>删除与保留</h2></div>
          <p>可随时在应用内删除记录与素材；如需彻底清除，请在系统设置中清除应用数据、卸载应用或清理浏览器站点数据。</p>
        </section>

        <section className="privacy-section card">
          <div className="privacy-section-heading"><HeartHandshake aria-hidden="true" /><h2>医疗免责声明</h2></div>
          <p>本应用仅用于个人资料记录与可视化，不提供诊断或治疗建议。识别结果可能存在误差，重要信息请以医疗机构原件与医务人员意见为准。</p>
        </section>
      </div>

      <section className="privacy-contact card">
        <h2>开源项目与联系</h2>
        <p>如有疑问请通过 CareJournal 代码仓库的公开 Issue 联系维护者，切勿在 Issue 中上传病历、检查图片或 API Key。</p>
      </section>
    </article>
  )
}
