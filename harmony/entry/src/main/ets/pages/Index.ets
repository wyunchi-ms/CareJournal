import { webview } from '@kit.ArkWeb';
import { common } from '@kit.AbilityKit';
import { CareJournalBridge } from '../bridge/CareJournalBridge';
import { interceptOhifAsset } from '../services/OhifAssets';

@Entry
@Component
struct Index {
  @State private splashVisible: boolean = true;
  @State private splashOpacity: number = 1;
  @State private iconProgress: number = 0;
  @State private sloganProgress: number = 0;
  private controller: webview.WebviewController = new webview.WebviewController();
  private splashIntroTimer: number = -1;
  private splashIntroFinished: boolean = false;
  private appReady: boolean = false;
  private abilityContext: common.UIAbilityContext = getContext(this) as common.UIAbilityContext;
  private bridge: CareJournalBridge = new CareJournalBridge(this.abilityContext);

  private bridgeMethods: string[] = [
    'getPlatformInfo',
    'appReady',
    'exitApp',
    'listEntities',
    'getEntity',
    'putEntity',
    'putEntities',
    'removeEntity',
    'replaceEntities',
    'removeCompletedOcrJobs',
    'persistImage',
    'readImage',
    'garbageCollectImages',
    'pickFiles',
    'saveFile',
    'httpPost',
    'cloudCredentialsGet',
    'cloudCredentialsSet',
    'cloudCredentialsRemove',
    'cloudRequest',
    'lanStart',
    'lanStop',
    'lanRefresh',
    'lanListPeers',
    'lanSendSync',
    'lanSetTransferActive',
    'lanCompleteSync',
    'lanRejectSync'
  ];

  aboutToDisappear(): void {
    clearTimeout(this.splashIntroTimer);
    this.bridge.shutdown().catch(() => undefined);
    this.controller.runJavaScript(
      `window.dispatchEvent(new CustomEvent('carejournal:harmony',{detail:{type:'background'}}))`
    );
    this.controller.deleteJavaScriptRegister('CareJournalHarmony');
  }

  onBackPress(): boolean {
    this.controller.runJavaScript(
      `window.dispatchEvent(new CustomEvent('carejournal:harmony',{detail:{type:'backPress'}}))`
    );
    return true;
  }

  private animateSplashIntro(): void {
    const ui = this.getUIContext();
    ui.animateTo({ duration: 420, curve: Curve.EaseOut }, () => {
      this.iconProgress = 1;
    });
    ui.animateTo({
      duration: 400,
      delay: 140,
      curve: Curve.EaseOut,
      onFinish: () => {
        this.splashIntroFinished = true;
        this.dismissSplashIfReady();
      }
    }, () => {
      this.sloganProgress = 1;
    });
  }

  private dismissSplashIfReady(): void {
    if (!this.appReady || !this.splashIntroFinished || this.splashOpacity === 0) {
      return;
    }
    this.getUIContext().animateTo({
      duration: 200,
      curve: Curve.EaseOut,
      onFinish: () => {
        this.splashVisible = false;
      }
    }, () => {
      this.splashOpacity = 0;
    });
  }

  build() {
    Stack({ alignContent: Alignment.Center }) {
      Column() {
        Web({
          src: 'resource://rawfile/www/index.html',
          controller: this.controller
        })
          .width('100%')
          .height('100%')
          .javaScriptAccess(true)
          .domStorageAccess(true)
          .databaseAccess(true)
          .fileAccess(true)
          // ArkWeb expects null to pass through despite the callback's non-null type.
          .onInterceptRequest((event) => interceptOhifAsset(this.abilityContext, event.request)!)
          .onConsole((event) => {
            if (event) {
              console.info(
                `[ArkWeb] ${event.message.getSourceId()}:${event.message.getLineNumber()} ${event.message.getMessage()}`
              );
            }
            return false;
          })
          .onErrorReceive((event) => {
            if (event) {
              console.error(
                `[ArkWeb] ${event.request.getRequestUrl()} ${event.error.getErrorCode()} ${event.error.getErrorInfo()}`
              );
            }
          })
          .javaScriptProxy({
            object: this.bridge,
            name: 'CareJournalHarmony',
            methodList: this.bridgeMethods,
            controller: this.controller
          })
          .onControllerAttached(() => {
            this.bridge.setAppReadySink(() => {
              this.appReady = true;
              this.dismissSplashIfReady();
            });
            this.bridge.setEventSink((detail: object) => {
              const serialized = JSON.stringify(detail)
                .replaceAll('\\', '\\\\')
                .replaceAll('`', '\\`')
                .replaceAll('${', '\\${');
              this.controller.runJavaScript(
                `window.dispatchEvent(new CustomEvent('carejournal:harmony',{detail:JSON.parse(\`${serialized}\`)}))`
              );
            });
            this.controller.registerJavaScriptProxy(
              this.bridge,
              'CareJournalHarmony',
              this.bridgeMethods
            );
          })
          .onPageEnd(() => {
            this.controller.runJavaScript(
              `window.dispatchEvent(new CustomEvent('carejournal:harmony',{detail:{type:'foreground'}}))`
            );
          });
      }
      .width('100%')
      .height('100%')

      if (this.splashVisible) {
        Column() {
          Image($r('app.media.app_icon'))
            .width(88)
            .height(88)
            .borderRadius(24)
            .opacity(this.iconProgress)
            .scale({ x: 0.9 + 0.1 * this.iconProgress, y: 0.9 + 0.1 * this.iconProgress })
          Text('放化疗只是一时\n愿康复如期而至')
            .margin({ top: 24 })
            .width('100%')
            .fontSize(22)
            .fontWeight(FontWeight.Medium)
            .fontColor('#3F302B')
            .letterSpacing(1)
            .textAlign(TextAlign.Center)
            .maxLines(2)
            .opacity(this.sloganProgress)
            .translate({ y: 8 * (1 - this.sloganProgress) })
        }
        .width('100%')
        .height('100%')
        .padding({ left: 24, right: 24, bottom: 104 })
        .justifyContent(FlexAlign.Center)
        .backgroundColor('#F7F1E8')
        .opacity(this.splashOpacity)
        .hitTestBehavior(HitTestMode.Block)
        .onAppear(() => {
          this.splashIntroTimer = setTimeout(() => this.animateSplashIntro(), 0);
        })
      }
    }
    .width('100%')
    .height('100%')
  }
}
