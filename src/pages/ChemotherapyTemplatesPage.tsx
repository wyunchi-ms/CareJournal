import { useState } from 'react'
import { ConfirmSheet } from '../components/ConfirmSheet'
import { ChemotherapyTemplateForm } from '../components/chemotherapy-templates/ChemotherapyTemplateForm'
import { ChemotherapyTemplateList } from '../components/chemotherapy-templates/ChemotherapyTemplateList'
import { ChemotherapyTemplatePreview } from '../components/chemotherapy-templates/ChemotherapyTemplatePreview'
import { DetailEditButton, Modal } from '../components/Modal'
import { getChemotherapyDayMedications, getChemotherapyTemplateDayPlans } from '../services/chemotherapy'
import { useApp } from '../store/AppContext'
import { newId, type ChemotherapyTemplate } from '../types'

export function ChemotherapyTemplatesPage() {
  const {
    chemotherapyTemplates = [],
    saveChemotherapyTemplate,
    reorderChemotherapyTemplates,
    deleteChemotherapyTemplate,
    readOnlyShare,
  } = useApp()
  const [selected, setSelected] = useState<ChemotherapyTemplate | 'new' | null>(null)
  const [mode, setMode] = useState<'preview' | 'edit'>('preview')
  const [deleting, setDeleting] = useState<ChemotherapyTemplate | null>(null)
  const [deleteBusy, setDeleteBusy] = useState(false)
  const [deleteError, setDeleteError] = useState('')

  async function duplicateTemplate(template: ChemotherapyTemplate) {
    const now = new Date().toISOString()
    const dayPlans = getChemotherapyTemplateDayPlans(template).map((plan) => ({
      ...plan,
      id: newId(),
      medicationItems: getChemotherapyDayMedications(plan).map((item) => ({ ...item, id: newId() })),
    }))
    await saveChemotherapyTemplate({
      ...template,
      id: newId(),
      name: `${template.name} 副本`,
      sortOrder: undefined,
      administrationDays: dayPlans.map((plan) => plan.day),
      dayPlans,
      createdAt: now,
      updatedAt: now,
    })
  }

  async function confirmDelete() {
    if (!deleting) return
    setDeleteBusy(true)
    setDeleteError('')
    try {
      await deleteChemotherapyTemplate(deleting.id)
      setDeleting(null)
    } catch (error) {
      setDeleteError(error instanceof Error ? error.message : '删除失败，请重试')
    } finally {
      setDeleteBusy(false)
    }
  }

  return <>
    <ChemotherapyTemplateList
      templates={chemotherapyTemplates}
      readOnly={Boolean(readOnlyShare)}
      onCreate={() => { setSelected('new'); setMode('edit') }}
      onOpen={(template) => { setSelected(template); setMode('preview') }}
      onDuplicate={(template) => void duplicateTemplate(template)}
      onDelete={(template) => { setDeleteError(''); setDeleting(template) }}
      onReorder={reorderChemotherapyTemplates}
    />
    {selected && <Modal title={selected === 'new' ? '新建治疗方案' : mode === 'preview' ? selected.name : '编辑治疗方案'} onClose={() => setSelected(null)} wide hideClose={selected !== 'new' && mode === 'preview'} headerAction={selected !== 'new' && mode === 'preview' && !readOnlyShare ? <DetailEditButton label="编辑方案" onClick={() => setMode('edit')} /> : undefined}>
      {selected !== 'new' && mode === 'preview'
        ? <ChemotherapyTemplatePreview template={selected} />
        : <ChemotherapyTemplateForm template={selected === 'new' ? undefined : selected} onClose={() => setSelected(null)} />}
    </Modal>}
    {deleting && <ConfirmSheet
      title="删除治疗方案"
      message={`确定删除“${deleting.name}”？`}
      description="此操作不可撤销。已用方案生成的病程事件会保留，但之后不能再用这个方案创建新计划。"
      busy={deleteBusy}
      error={deleteError}
      onCancel={() => setDeleting(null)}
      onConfirm={() => void confirmDelete()}
    />}
  </>
}
