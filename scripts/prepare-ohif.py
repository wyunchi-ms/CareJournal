"""Prepare the pinned OHIF distribution for CareJournal's offline viewer."""

import gzip
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import tarfile
import tempfile
from urllib.request import Request, urlopen


ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / "scripts" / "ohif"
OUTPUT = ROOT / "public" / "ohif"
CACHE = ROOT / ".tmp" / "ohif"
VERSION = "3.13.13"
DIGEST = "c3d1ff51a5c10e110e9e318e0c5a578afefea6b416d9df3996ea76a1637ddfa0"
REGISTRY = "https://registry-1.docker.io/v2/ohif/app"
MAIN_BUNDLE = "app.bundle.f9f9ae1d1fe23d3a.js"
HTML_PREFIX = "usr/share/nginx/html/"
LICENSE_DIGEST = "943fd7d6bde7cdcdf82d274015bc47c81d93b5f88181ab3ae3fc3e2440f8afec"


def fetch(url, token=None):
    headers = {"Accept": "application/vnd.docker.distribution.manifest.v2+json"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    return urlopen(Request(url, headers=headers), timeout=120)


def file_hash(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def verified_file(path, url, digest, token=None):
    if path.is_file() and file_hash(path) == digest:
        return
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as dest:
        temp = Path(dest.name)
    try:
        with fetch(url, token() if token else None) as response, temp.open("wb") as dest:
            shutil.copyfileobj(response, dest)
        if file_hash(temp) != digest:
            raise RuntimeError(f"OHIF download digest mismatch: {path.name}")
        os.replace(temp, path)
    finally:
        temp.unlink(missing_ok=True)


def extract(target):
    token = None

    def registry_token():
        nonlocal token
        if token is None:
            with fetch("https://auth.docker.io/token?service=registry.docker.io&scope=repository:ohif/app:pull") as response:
                token = json.load(response)["token"]
        return token

    manifest = CACHE / f"{DIGEST}.json"
    verified_file(manifest, f"{REGISTRY}/manifests/sha256:{DIGEST}", DIGEST, registry_token)
    for layer in json.loads(manifest.read_bytes())["layers"]:
        digest = layer["digest"].removeprefix("sha256:")
        archive = CACHE / f"{digest}.tar.gz"
        verified_file(archive, f"{REGISTRY}/blobs/sha256:{digest}", digest, registry_token)
        with tarfile.open(archive, "r:gz") as tar:
            for entry in tar:
                if not entry.isfile() or not entry.name.startswith(HTML_PREFIX):
                    continue
                relative = entry.name.removeprefix(HTML_PREFIX)
                if relative.endswith(".br") or any(part.startswith(".wh.") for part in relative.split("/")):
                    continue
                path = (target / relative).resolve()
                if not path.is_relative_to(target):
                    raise RuntimeError(f"Invalid OHIF asset path: {relative}")
                path.parent.mkdir(parents=True, exist_ok=True)
                with tar.extractfile(entry) as source, path.open("wb") as dest:
                    shutil.copyfileobj(source, dest)
    for compressed in target.rglob("*.gz"):
        with gzip.open(compressed, "rb") as source, compressed.with_suffix("").open("wb") as dest:
            shutil.copyfileobj(source, dest)
        compressed.unlink()
    license_path = CACHE / "OHIF-LICENSE.txt"
    verified_file(license_path, f"https://raw.githubusercontent.com/OHIF/Viewers/v{VERSION}/LICENSE", LICENSE_DIGEST)
    shutil.copyfile(license_path, target / license_path.name)


def prepare(target):
    bundle = target / MAIN_BUNDLE
    source = bundle.read_text(encoding="utf-8")
    extension_hash = "b25ff52c448284f1"
    extension = target / f"89.bundle.{extension_hash}.js"
    extension_source = extension.read_text(encoding="utf-8")
    # Keep OHIF's explicit sort controls, but don't reorder or scroll on stream updates.
    for old, new, count in [
        ("if (!customMapDisplaySets) {\n", "if (!customMapDisplaySets && !window.CareJournalOhif.isConnected()) {\n", 3),
        ("if (options?.madeInClient) {\n          setJumpToDisplaySet",
         "if (options?.madeInClient && !window.CareJournalOhif.isConnected()) {\n          setJumpToDisplaySet", 1),
    ]:
        if extension_source.count(old) != count:
            raise RuntimeError(f"OHIF {VERSION} sidebar patch anchor changed: {old}")
        extension_source = extension_source.replace(old, new)
    extension_patches = [
        (
            "    displaySet.setAttribute('studyInstanceUid', instances[0].StudyInstanceUID);",
            "    if (window.CareJournalOhif.isConnected()) {\n"
            "      displaySet.addInstances = function (incoming) {\n"
            "        const added = incoming.filter(instance => !isMultiFrame(instance) && !isSingleImageModality(instance.Modality));\n"
            "        if (!added.length) return undefined;\n"
            "        this.instances.push(...added);\n"
            "        const imageIds = appContext.extensionManager.getActiveDataSource()[0].getImageIdsForDisplaySet(this);\n"
            "        const info = getDisplaySetInfo(this.instances, imageIds);\n"
            "        this.setAttributes({ numImageFrames: this.instances.length, isReconstructable: info.value,\n"
            "          averageSpacingBetweenFrames: info.averageSpacingBetweenFrames,\n"
            "          isDynamicVolume: info.isDynamicVolume, dynamicVolumeInfo: info.dynamicVolumeInfo,\n"
            "          countIcon: info.value ? 'icon-mpr' : undefined,\n"
            "          volumeLoaderSchema: info.isDynamicVolume ? DYNAMIC_VOLUME_LOADER_SCHEME : DEFAULT_VOLUME_LOADER_SCHEME,\n"
            "          messages: getDisplaySetMessages(this.instances, info.value, info.isDynamicVolume) });\n"
            "        this.sort(appContext.servicesManager.services.customizationService);\n"
            "        this.instance = this.instances[0];\n"
            "        return this;\n"
            "      };\n"
            "    }\n"
            "    displaySet.setAttribute('studyInstanceUid', instances[0].StudyInstanceUID);",
        ),
        (
            "  const {\n    name\n  } = dicomLocalConfig;\n  const implementation = {",
            "  const {\n    name\n  } = dicomLocalConfig;\n"
            "  const registered = new WeakSet();\n"
            "  const implementation = {\n"
            "    registerStreamingInstances(instances) {\n"
            "      for (const instance of instances) {\n"
            "        if (registered.has(instance)) continue;\n"
            "        registered.add(instance);\n"
            "        const { url, StudyInstanceUID, SeriesInstanceUID, SOPInstanceUID } = instance;\n"
            "        if (!url) continue;\n"
            "        setNonEnumerableInstanceProperty(instance, 'imageId', url);\n"
            "        DicomLocalDataSource_metadataProvider.addImageIdToUIDs(url, {\n"
            "          StudyInstanceUID, SeriesInstanceUID, SOPInstanceUID, frameNumber: 1\n"
            "        });\n"
            "      }\n"
            "    },",
        ),
        (
            "  const tabs = createStudyBrowserTabs(StudyInstanceUIDs, studyDisplayList, displaySets);",
            "  const tabs = createStudyBrowserTabs(StudyInstanceUIDs, studyDisplayList, displaySets);\n"
            "  if (window.CareJournalOhif.isConnected()) {\n"
            "    for (const tab of tabs) {\n"
            "      const study = tab.studies.find(item => item.studyInstanceUid === StudyInstanceUIDs[0]);\n"
            "      if (study) tab.studies = [{ ...study, displaySets }];\n"
            "    }\n"
            "  }",
        ),
        (
            "      displaySetPromise = this.service._setStackViewport(viewport, viewportData, viewportInfo);",
            "      if (keepCamera && window.CareJournalOhif.isConnected()) {\n"
            "        const runRemount = (vp, data, info) => {\n"
            "          const stack = data.data[0];\n"
            "          const hasImage = Boolean(vp.getImageData?.());\n"
            "          const currentImageId = hasImage ? vp.getCurrentImageId?.() : undefined;\n"
            "          const index = currentImageId ? stack.imageIds.indexOf(currentImageId) : -1;\n"
            "          const camera = hasImage ? vp.getCamera() : null;\n"
            "          const rawProps = hasImage ? vp.getProperties() : null;\n"
            "          let properties = null;\n"
            "          if (rawProps) {\n"
            "            const { voiRange, ...rest } = rawProps;\n"
            "            properties = rest;\n"
            "            // setStack clears VOI while loading; in that case keep the newly computed range.\n"
            "            if (Number.isFinite(voiRange?.lower) && Number.isFinite(voiRange?.upper)) {\n"
            "              properties.voiRange = voiRange;\n"
            "            }\n"
            "          }\n"
            "          if (index >= 0) stack.initialImageIndex = index;\n"
            "          return this.service._setStackViewport(vp, data, info).then(() => {\n"
            "            if (properties) vp.setProperties(properties);\n"
            "            if (camera && Number.isFinite(camera.parallelScale)) vp.setCamera(camera);\n"
            "            vp.render();\n"
            "          });\n"
            "        };\n"
            "        const map = this._cjRemounts || (this._cjRemounts = new Map());\n"
            "        const existing = map.get(viewport.id);\n"
            "        if (existing) {\n"
            "          existing.pending = { viewport, viewportData, viewportInfo };\n"
            "          displaySetPromise = existing.promise;\n"
            "        } else {\n"
            "          const entry = { pending: null, promise: null };\n"
            "          const drain = (vp, data, info) => runRemount(vp, data, info).then(() => {\n"
            "            if (entry.pending) {\n"
            "              const next = entry.pending;\n"
            "              entry.pending = null;\n"
            "              const nextUid = next.viewportData?.data?.[0]?.displaySetInstanceUID;\n"
            "              if (!nextUid || next.viewportInfo.hasDisplaySet(nextUid)) {\n"
            "                return drain(next.viewport, next.viewportData, next.viewportInfo);\n"
            "              }\n"
            "            }\n"
            "            map.delete(viewport.id);\n"
            "          }, (err) => {\n"
            "            map.delete(viewport.id);\n"
            "            throw err;\n"
            "          });\n"
            "          entry.promise = drain(viewport, viewportData, viewportInfo);\n"
            "          map.set(viewport.id, entry);\n"
            "          displaySetPromise = entry.promise;\n"
            "        }\n"
            "      } else {\n"
            "        displaySetPromise = this.service._setStackViewport(viewport, viewportData, viewportInfo);\n"
            "      }",
        ),
        (
            "    const displaySetPromise = this._setDisplaySets(viewport, viewportData, viewportInfo, presentations);\n"
            "\n"
            "    // The broadcast event here ensures that listeners have a valid, up to date\n"
            "    // viewport to access.  Doing it too early can result in exceptions or\n"
            "    // invalid data.\n"
            "    displaySetPromise.then(() => {\n"
            "      this._broadcastEvent(this.EVENTS.VIEWPORT_DATA_CHANGED, {\n"
            "        viewportData,\n"
            "        viewportId\n"
            "      });\n"
            "    });",
            "    this.backend?._cjRemounts?.delete(viewportId);\n"
            "    const displaySetPromise = this._setDisplaySets(viewport, viewportData, viewportInfo, presentations);\n"
            "\n"
            "    // The broadcast event here ensures that listeners have a valid, up to date\n"
            "    // viewport to access.  Doing it too early can result in exceptions or\n"
            "    // invalid data.\n"
            "    displaySetPromise.then(() => {\n"
            "      this._broadcastEvent(this.EVENTS.VIEWPORT_DATA_CHANGED, {\n"
            "        viewportData,\n"
            "        viewportId\n"
            "      });\n"
            "      if (window.CareJournalOhif.isConnected()) {\n"
            "        window.CareJournalOhif.syncStreamingViewports(viewportId);\n"
            "      }\n"
            "    });",
        ),
        (
            "    return viewportData.data.displaySetInstanceUID === displaySetInstanceUID;",
            "    return Array.isArray(viewportData.data)\n"
            "      ? viewportData.data.some(item => item.displaySetInstanceUID === displaySetInstanceUID)\n"
            "      : viewportData.data.displaySetInstanceUID === displaySetInstanceUID;",
        ),
        (
            "      // remove images from the cache to be able to re-load them\n",
            "      if (window.CareJournalOhif.isConnected() && Array.isArray(viewportData.data)) {\n"
            "        return { ...viewportData, data: viewportData.data.map(item =>\n"
            "          item.displaySetInstanceUID === invalidatedDisplaySetInstanceUID ? { ...item, imageIds } : item\n"
            "        ) };\n"
            "      }\n"
            "      // remove images from the cache to be able to re-load them\n",
        ),
        (
            "    const displaySetPromise = this.backend.remount(viewport, viewportData, viewportInfo, keepCamera);",
            "    if (window.CareJournalOhif.isConnected()) viewportInfo.setViewportData(viewportData);\n"
            "    const displaySetPromise = this.backend.remount(viewport, viewportData, viewportInfo, keepCamera);",
        ),
    ]
    for old, new in extension_patches:
        if extension_source.count(old) != 1:
            raise RuntimeError(f"OHIF {VERSION} extension patch anchor changed: {old}")
        extension_source = extension_source.replace(old, new)
    extension_bytes = extension_source.encode("utf-8")
    patched_extension_hash = hashlib.sha256(extension_bytes).hexdigest()[:16]
    (target / f"89.bundle.{patched_extension_hash}.js").write_bytes(extension_bytes)
    extension.unlink()
    patches = [
        (f'89: "{extension_hash}"', f'89: "{patched_extension_hash}"'),
        # Use hash history so packaged hosts only serve static files.
        ("function createBrowserHistory(options) {\n",
         "function createBrowserHistory(options) { return createHashHistory(options); }\n"
         "function careJournalOriginalBrowserHistory(options) {\n"),
        ('__webpack_require__.p = "/";', '__webpack_require__.p = window.CareJournalOhif.assetBase;'),
        (
            "    const SubscriptionDisplaySetsChanged = displaySetService.subscribe(displaySetService.EVENTS.DISPLAY_SETS_CHANGED, () => {\n"
            "      displaySetService.sortDisplaySets(selectedSort.sortFunction, sortDirection, true);",
            "    if (window.CareJournalOhif.isConnected()) return;\n"
            "    const SubscriptionDisplaySetsChanged = displaySetService.subscribe(displaySetService.EVENTS.DISPLAY_SETS_CHANGED, () => {\n"
            "      displaySetService.sortDisplaySets(selectedSort.sortFunction, sortDirection, true);",
        ),
        (
            "const processFile = async file => {\n  try {",
            "const processFile = async (file, ingest) => {\n  try {",
        ),
        (
            "    core_src/* .DicomMetadataStore.addInstance */.H8.addInstance(dicomJSONDataset);",
            "    if (ingest) return ingest(dicomJSONDataset);\n"
            "    core_src/* .DicomMetadataStore.addInstance */.H8.addInstance(dicomJSONDataset);",
        ),
        (
            "    navigate(`/${modePath}?${decodeURIComponent(query.toString())}`);",
            "    navigate(`/${modePath}?${query.toString()}`);",
        ),
        (
            "  // Set body style\n  (0,react.useEffect)(() => {\n"
            "    document.body.classList.add('bg-background');",
            "  (0,react.useEffect)(() => window.CareJournalOhif.connect(async files => {\n"
            "    setDropInitiated(true);\n"
            "    const bridge = window.CareJournalOhif;\n"
            "    const store = core_src/* .DicomMetadataStore */.H8;\n"
            "    let seeded = false;\n"
            "    for await (const item of files) {\n"
            "      const file = item && item.file ? item.file : item;\n"
            "      const fileExamId = item && item.examId ? item.examId : bridge.examId;\n"
            "      const ok = await processFile(file, dataset => {\n"
            "        if (!dataset.StudyInstanceUID || !dataset.SeriesInstanceUID || !dataset.SOPInstanceUID) return false;\n"
            "        bridge.registerDatasetExam(dataset.StudyInstanceUID, dataset.SeriesInstanceUID, fileExamId);\n"
            "        if (seeded) store.addInstances([dataset], true);\n"
            "        else store.addInstance(dataset);\n"
            "        return true;\n"
            "      });\n"
            "      bridge.parsed(Boolean(ok), fileExamId);\n"
            "      if (ok && !seeded) {\n"
            "        seeded = true;\n"
            "        const query = new URLSearchParams({ StudyInstanceUIDs: store.getStudyInstanceUIDs()[0], datasources: 'dicomlocal' });\n"
            "        navigate(`/${modePath}?${query.toString()}`);\n"
            "        await bridge.waitForRoute();\n"
            "      }\n"
            "    }\n"
            "    if (!seeded) throw new Error('No readable DICOM study');\n"
            "    bridge.syncStreamingViewports();\n"
            "  }), []);\n"
            "  // Set body style\n  (0,react.useEffect)(() => {\n"
            "    document.body.classList.add('bg-background');",
        ),
        (
            "  return /*#__PURE__*/react.createElement(dist_es/* [\"default\"] */.A, {\n    ref: dropzoneRef,",
            "  if (dropInitiated && window.CareJournalOhif.isConnected()) return null;\n"
            "  return /*#__PURE__*/react.createElement(dist_es/* [\"default\"] */.A, {\n    ref: dropzoneRef,",
        ),
        (
            "  });\n  return unsubscriptions;\n}\n;// CONCATENATED MODULE: ./routes/Mode/updateAuthServiceAndCleanUrl.ts",
            "  });\n  window.CareJournalOhif.routeReady(servicesManager.services);\n"
            "  return unsubscriptions;\n}\n;// CONCATENATED MODULE: ./routes/Mode/updateAuthServiceAndCleanUrl.ts",
        ),
        (
            "    displaySetService.makeDisplaySets(seriesMetadata.instances, {\n      madeInClient\n    });",
            "    if (madeInClient && window.CareJournalOhif.isConnected()) {\n"
            "      dataSource.registerStreamingInstances?.(seriesMetadata.instances);\n"
            "    }\n"
            "    const added = displaySetService.makeDisplaySets(seriesMetadata.instances, { madeInClient });\n"
            "    if (madeInClient) window.CareJournalOhif.fillGrid(added);",
        ),
        (
            "const StudyItem = ({\n  date,\n  description,\n  numInstances,",
            "const StudyItem = ({\n  date,\n  description,\n  bodyRegion,\n  numInstances,",
        ),
        (
            '  }, modalities), /*#__PURE__*/react.createElement("div", null, numInstances)), StudyMenuItems',
            '  }, modalities), /*#__PURE__*/react.createElement("div", {'
            '\n    className: bodyRegion !== undefined ? "cj-study-region" : undefined'
            '\n  }, bodyRegion ?? numInstances)), StudyMenuItems',
        ),
        (
            "    return tabData?.studies?.map(({",
            "    const renderStudy = ({",
        ),
        (
            "      displaySets\n    }) => {\n      const isExpanded = expandedStudyInstanceUIDs.includes(studyInstanceUid);",
            "      displaySets\n    }, exam) => {\n      const isExpanded = expandedStudyInstanceUIDs.includes(studyInstanceUid);",
        ),
        (
            '        date: date,\n        description: description,\n        numInstances: numInstances,\n        isExpanded: isExpanded,',
            '        date: exam?.date || date,\n        description: exam?.title || description,'
            '\n        bodyRegion: exam ? exam.bodyRegion || "未标记" : undefined,'
            '\n        numInstances: numInstances,\n        isExpanded: isExpanded,',
        ),
        (
            "        StudyInstanceUID: studyInstanceUid\n      }));\n    });\n  };",
            "        StudyInstanceUID: studyInstanceUid\n      }));\n    };"
            "\n    const studies = tabData?.studies ?? [];"
            "\n    const bridge = window.CareJournalOhif;"
            "\n    const { catalog } = bridge;"
            "\n    if (!catalog.length) return studies.map(study => renderStudy(study));"
            "\n    const h = react.createElement;"
            "\n    const allDisplaySets = studies.flatMap(study => study.displaySets || []);"
            "\n    const regionMap = new Map();"
            "\n    for (const item of catalog) {"
            "\n      const label = item.bodyRegion || '未标记';"
            "\n      regionMap.set(label, (regionMap.get(label) || 0) + 1);"
            "\n    }"
            "\n    const regions = [...regionMap.entries()];"
            "\n    const visibleCatalog = cjRegionFilter === 'ALL'"
            "\n      ? catalog"
            "\n      : catalog.filter(item => (item.bodyRegion || '未标记') === cjRegionFilter);"
            "\n    const activeUids = [...(activeDisplaySetInstanceUIDs || []), ...bridge.activeMri3dUids()];"
            "\n    return h('div', { className: 'cj-study-archive', role: 'list', 'aria-label': '核磁检查' },"
            "\n      catalog.length > 1 && h('div', { className: 'cj-study-toolbar' },"
            "\n        regions.length > 1 && h('div', { className: 'cj-region-filters', role: 'group', 'aria-label': '按部位筛选' },"
            "\n          h('button', {"
            "\n            type: 'button',"
            "\n            className: 'cj-region-pill' + (cjRegionFilter === 'ALL' ? ' active' : ''),"
            "\n            onClick: () => setCjRegionFilter('ALL'),"
            "\n          }, '全部', h('span', { className: 'cj-region-count' }, catalog.length)),"
            "\n          regions.map(([label, count]) => h('button', {"
            "\n            key: label,"
            "\n            type: 'button',"
            "\n            className: 'cj-region-pill' + (cjRegionFilter === label ? ' active' : ''),"
            "\n            onClick: () => setCjRegionFilter(label),"
            "\n          }, label, h('span', { className: 'cj-region-count' }, count)))),"
            "\n        h('div', { className: 'cj-study-tip' }, '点击其他日期原地展开，拖拽序列到视窗对比')),"
            "\n      visibleCatalog.map(exam => {"
            "\n        const state = bridge.getExamState(exam.id);"
            "\n        if (!state) {"
            "\n          return h('div', { key: exam.id, role: 'listitem' },"
            "\n            h('button', {"
            "\n              type: 'button',"
            "\n              className: 'cj-study-row',"
            "\n              title: '点击展开并加载本次检查序列，可与其他日期并排对比',"
            "\n              onClick: () => bridge.loadExam(exam.id),"
            "\n            },"
            "\n              h('span', { className: 'cj-study-meta' },"
            "\n                h('span', null, exam.date || '日期未识别'),"
            "\n                h('small', { title: exam.title }, exam.title)),"
            "\n              h('span', { className: 'cj-study-region' },"
            "\n                exam.has3d && h('span', { className: 'cj-study-3d-badge' }, '3D'),"
            "\n                h('span', null, exam.bodyRegion || '未标记'),"
            "\n                h('span', { className: 'cj-study-load-hint', 'aria-hidden': 'true' }, '+'))));"
            "\n        }"
            "\n        const isExpanded = bridge.isExamExpanded(exam.id);"
            "\n        const examDisplaySets = bridge.displaySetsForExam(exam.id, allDisplaySets);"
            "\n        const dicomModalities = [...new Set(examDisplaySets.map(ds => ds.modality).filter(m => m && m !== '3D'))];"
            "\n        const modalities = state.status === 'loading'"
            "\n          ? (state.total > 0 ? `加载中 ${state.loaded + state.failed}/${state.total}` : '加载中…')"
            "\n          : (dicomModalities.join('\\\\') || (examDisplaySets.length ? '3D' : ''));"
            "\n        return h('div', { key: exam.id, role: 'listitem', 'aria-current': isExpanded ? 'true' : undefined },"
            "\n          h(StudyItem, {"
            "\n            date: exam.date || '日期未识别',"
            "\n            description: exam.title || '',"
            "\n            bodyRegion: exam.bodyRegion || '未标记',"
            "\n            numInstances: examDisplaySets.length,"
            "\n            isExpanded,"
            "\n            isActive: isExpanded,"
            "\n            displaySets: examDisplaySets,"
            "\n            modalities,"
            "\n            onClick: () => bridge.toggleExamExpanded(exam.id),"
            "\n            onClickThumbnail: (uid) => { bridge.handleThumbnailClick(uid, onClickThumbnail, onDoubleClickThumbnail); },"
            "\n            onDoubleClickThumbnail: (uid) => { if (!bridge.handleMri3dDoubleClick(uid)) { onDoubleClickThumbnail(uid); bridge.collapseLeftPanelOnNarrow(); } },"
            "\n            onClickUntrack,"
            "\n            activeDisplaySetInstanceUIDs: activeUids,"
            "\n            'data-cy': 'thumbnail-list',"
            "\n            viewPreset,"
            "\n            ThumbnailMenuItems,"
            "\n            StudyMenuItems,"
            "\n            StudyInstanceUID: exam.id,"
            "\n          }),"
            "\n          state.status === 'loading' && isExpanded && examDisplaySets.length === 0 &&"
            "\n            h('div', { className: 'cj-study-loading-hint', role: 'status' },"
            "\n              h('span', { className: 'cj-study-loading-dot', 'aria-hidden': 'true' }),"
            "\n              h('span', null, '正在加载序列，稍候即可拖拽对比…')));"
            "\n      }));"
            "\n  };",
        ),
        (
            "  const getTabContent = () => {",
            "  const [, setCjMri3dTick] = (0,react.useState)(0);\n"
            "  const [cjRegionFilter, setCjRegionFilter] = (0,react.useState)('ALL');\n"
            "  (0,react.useEffect)(() => window.CareJournalOhif.subscribeMri3d(() => setCjMri3dTick(n => n + 1)), []);\n"
            "  const getTabContent = () => {",
        ),
        (
            "        displaySets: displaySets,\n"
            "        modalities: modalities,\n"
            "        isActive: isExpanded,\n"
            "        onClick: () => onClickStudy(studyInstanceUid),\n"
            "        onClickThumbnail: onClickThumbnail,\n"
            "        onDoubleClickThumbnail: onDoubleClickThumbnail,\n"
            "        onClickUntrack: onClickUntrack,\n"
            "        activeDisplaySetInstanceUIDs: activeDisplaySetInstanceUIDs,",
            "        displaySets: [...window.CareJournalOhif.mri3dDisplaySets(), ...(displaySets || [])],\n"
            "        modalities: modalities,\n"
            "        isActive: isExpanded,\n"
            "        onClick: () => onClickStudy(studyInstanceUid),\n"
            "        onClickThumbnail: (uid) => { window.CareJournalOhif.handleThumbnailClick(uid, onClickThumbnail, onDoubleClickThumbnail); },\n"
            "        onDoubleClickThumbnail: (uid) => { if (!window.CareJournalOhif.handleMri3dDoubleClick(uid)) { onDoubleClickThumbnail(uid); window.CareJournalOhif.collapseLeftPanelOnNarrow(); } },\n"
            "        onClickUntrack: onClickUntrack,\n"
            "        activeDisplaySetInstanceUIDs: [...(activeDisplaySetInstanceUIDs || []), ...window.CareJournalOhif.activeMri3dUids()],",
        ),
        (
            "  const onDropHandler = (viewportId, {\n"
            "    displaySetInstanceUID\n"
            "  }) => {\n"
            "    const {\n"
            "      viewportGridService\n"
            "    } = servicesManager.services;",
            "  const onDropHandler = (viewportId, {\n"
            "    displaySetInstanceUID\n"
            "  }) => {\n"
            "    const {\n"
            "      viewportGridService\n"
            "    } = servicesManager.services;\n"
            "    if (window.CareJournalOhif.handleMri3dDrop(viewportId, displaySetInstanceUID)) {\n"
            "      viewportGridService.setActiveViewportId(viewportId);\n"
            "      return;\n"
            "    }",
        ),
        (
            '      }, /*#__PURE__*/react.createElement("div", {\n'
            '        "data-cy": "viewport-pane",\n'
            '        "data-is-active": isActive,\n'
            '        className: "flex h-full w-full min-w-[5px] flex-col"\n'
            '      }, /*#__PURE__*/react.createElement(ViewportComponent, {',
            '      }, /*#__PURE__*/react.createElement("div", {\n'
            '        "data-cy": "viewport-pane",\n'
            '        "data-viewport-id": viewportId,\n'
            '        "data-is-active": isActive,\n'
            '        className: "relative flex h-full w-full min-w-[5px] flex-col"\n'
            '      }, /*#__PURE__*/react.createElement(ViewportComponent, {',
        ),
        (
            '  }, props), /*#__PURE__*/react.createElement("div", {\n'
            '    className: "relative h-[48px] items-center"\n'
            '  }, /*#__PURE__*/react.createElement("div", {\n'
            '    className: "absolute left-0 top-1/2 flex -translate-y-1/2 items-center"\n'
            '  }, /*#__PURE__*/react.createElement("div", {\n'
            '    className: classnames_default()(\'mr-3 inline-flex items-center\', isReturnEnabled && \'cursor-pointer\'),\n'
            '    onClick: onClickReturn,\n'
            '    "data-cy": "return-to-work-list"\n'
            '  },',
            '  }, props), /*#__PURE__*/react.createElement("div", {\n'
            '    className: "relative h-[48px] items-center cj-ohif-header",\n'
            '    "data-cj-ohif-header": "true"\n'
            '  }, /*#__PURE__*/react.createElement("div", {\n'
            '    className: "absolute left-0 top-1/2 flex -translate-y-1/2 items-center cj-ohif-header-left"\n'
            '  }, react.createElement("button", {\n'
            '    type: "button",\n'
            '    className: "cj-mobile-studies-btn",\n'
            '    "aria-label": "展开或收起序列与 3D 列表",\n'
            '    onClick: () => window.CareJournalOhif.toggleLeftPanel()\n'
            '  }, "☰ 序列"), /*#__PURE__*/react.createElement("div", {\n'
            '    className: classnames_default()(\'mr-3 inline-flex items-center\', isReturnEnabled && \'cursor-pointer\'),\n'
            '    onClick: onClickReturn,\n'
            '    "data-cy": "return-to-work-list"\n'
            '  },',
        ),
        (
            "  }))))))));\n}\n/* export default */ const components_Header_Header",
            "  })))), window.CareJournalOhif.isConnected() && react.createElement(Button_Button, {"
            "\n    type: 'button', variant: 'ghost', size: 'icon',"
            "\n    className: 'ml-1 h-10 w-10 shrink-0 text-primary hover:bg-muted',"
            "\n    'aria-label': '关闭 DICOM 阅片', title: '关闭',"
            "\n    onClick: () => window.CareJournalOhif.notify('close')"
            "\n  }, react.createElement(Icons.Close, { 'aria-hidden': true }))))));"
            "\n}\n/* export default */ const components_Header_Header",
        ),
        (
            "const hangingProtocolIdToUse = hangingProtocolService.getProtocolById(runTimeHangingProtocolId) ? runTimeHangingProtocolId : hangingProtocol;",
            "const hangingProtocolIdToUse = hangingProtocolService.getProtocolById(runTimeHangingProtocolId)"
            "\n        ? runTimeHangingProtocolId"
            "\n        : window.CareJournalOhif.defaultGridProtocol(hangingProtocolService, hangingProtocol);",
        ),
        # The same VOI fix as jojo-history: don't index scalar LUT functions.
        (
            "(voiLutModule.voiLUTFunction?.length &&\n"
            "                    voiLutModule.voiLUTFunction[0]) ||",
            "(Array.isArray(voiLutModule.voiLUTFunction)\n"
            "                    ? voiLutModule.voiLUTFunction[0]\n"
            "                    : voiLutModule.voiLUTFunction) ||",
        ),
    ]
    for old, new in patches:
        if source.count(old) != 1:
            raise RuntimeError(f"OHIF {VERSION} patch anchor changed: {old}")
        source = source.replace(old, new)
    patched = source.encode("utf-8")
    name = f"app.bundle.{hashlib.sha256(patched).hexdigest()[:16]}.js"
    (target / name).write_bytes(patched)
    bundle.unlink()
    # Worker bootstraps have their own webpack runtime and must resolve sibling chunks.
    for script in target.glob("*.js"):
        if script.name == name:
            continue
        javascript = script.read_bytes()
        relocated = re.sub(
            rb'(__webpack_require__\.p\s*=\s*)"/";',
            rb'\1new URL("./", self.location.href).href;',
            javascript,
        )
        if relocated != javascript:
            script.write_bytes(relocated)
    css = target / "app.bundle.css"
    css.write_bytes(css.read_bytes().replace(b"url(/", b"url(./"))
    bridge = SOURCE / "bridge.js"
    bridge_name = f"carejournal-ohif.{file_hash(bridge)[:16]}.js"
    studies_css = SOURCE / "studies.css"
    studies_name = f"carejournal-studies.{file_hash(studies_css)[:16]}.css"
    (target / "index.html").write_text(
        (SOURCE / "index.html").read_text(encoding="utf-8")
        .replace("__OHIF_BUNDLE__", name).replace("__CAREJOURNAL_BRIDGE__", bridge_name)
        .replace("__CAREJOURNAL_STUDIES__", studies_name),
        encoding="utf-8",
    )
    shutil.copyfile(bridge, target / bridge_name)
    shutil.copyfile(studies_css, target / studies_name)


def main():
    inputs = [Path(__file__), *sorted(SOURCE.iterdir())]
    stamp = hashlib.sha256("".join(file_hash(path) for path in inputs).encode()).hexdigest()
    stamp_file = CACHE / "prepared"
    if stamp_file.is_file() and stamp_file.read_text() == stamp and (OUTPUT / "index.html").is_file():
        return

    CACHE.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=CACHE) as directory:
        target = Path(directory).resolve()
        extract(target)
        prepare(target)
        if OUTPUT.exists():
            shutil.rmtree(OUTPUT)
        OUTPUT.parent.mkdir(parents=True, exist_ok=True)
        os.replace(target, OUTPUT)
    stamp_file.write_text(stamp)
    print(f"Prepared offline OHIF {VERSION} in {OUTPUT}")


if __name__ == "__main__":
    main()
