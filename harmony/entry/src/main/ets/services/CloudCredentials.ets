import { common } from '@kit.AbilityKit';
import { fileIo as fs } from '@kit.CoreFileKit';
import { util } from '@kit.ArkTS';
import { huks } from '@kit.UniversalKeystoreKit';
import { cryptoFramework } from '@kit.CryptoArchitectureKit';

interface SealedCredentials {
  version: number;
  nonce: string;
  ciphertext: string;
}

const KEY_ALIAS = 'carejournal.cloud.credentials.v1';
const FILE_NAME = 'cloud-credentials.v1';

export class CloudCredentials {
  private readonly path: string;
  private readonly base64 = new util.Base64Helper();

  constructor(context: common.UIAbilityContext) {
    this.path = `${context.filesDir}/${FILE_NAME}`;
  }

  private async ensureKey(): Promise<void> {
    if (await huks.hasKeyItem(KEY_ALIAS, {})) return;
    try {
      await huks.generateKeyItem(KEY_ALIAS, {
        properties: [
          { tag: huks.HuksTag.HUKS_TAG_ALGORITHM, value: huks.HuksKeyAlg.HUKS_ALG_AES },
          { tag: huks.HuksTag.HUKS_TAG_KEY_SIZE, value: huks.HuksKeySize.HUKS_AES_KEY_SIZE_256 },
          {
            tag: huks.HuksTag.HUKS_TAG_PURPOSE,
            value: huks.HuksKeyPurpose.HUKS_KEY_PURPOSE_ENCRYPT | huks.HuksKeyPurpose.HUKS_KEY_PURPOSE_DECRYPT
          },
          { tag: huks.HuksTag.HUKS_TAG_BLOCK_MODE, value: huks.HuksCipherMode.HUKS_MODE_GCM },
          { tag: huks.HuksTag.HUKS_TAG_PADDING, value: huks.HuksKeyPadding.HUKS_PADDING_NONE }
        ]
      });
    } catch (_) {
      if (!await huks.hasKeyItem(KEY_ALIAS, {})) throw new Error('无法生成安全凭据密钥');
    }
  }

  private async transform(input: Uint8Array, nonce: Uint8Array, encrypt: boolean,
    tag?: Uint8Array): Promise<Uint8Array> {
    const properties: huks.HuksParam[] = [
      { tag: huks.HuksTag.HUKS_TAG_ALGORITHM, value: huks.HuksKeyAlg.HUKS_ALG_AES },
      {
        tag: huks.HuksTag.HUKS_TAG_PURPOSE,
        value: encrypt ? huks.HuksKeyPurpose.HUKS_KEY_PURPOSE_ENCRYPT : huks.HuksKeyPurpose.HUKS_KEY_PURPOSE_DECRYPT
      },
      { tag: huks.HuksTag.HUKS_TAG_BLOCK_MODE, value: huks.HuksCipherMode.HUKS_MODE_GCM },
      { tag: huks.HuksTag.HUKS_TAG_PADDING, value: huks.HuksKeyPadding.HUKS_PADDING_NONE },
      { tag: huks.HuksTag.HUKS_TAG_NONCE, value: nonce }
    ];
    if (!encrypt) {
      properties.push({ tag: huks.HuksTag.HUKS_TAG_AE_TAG, value: tag as Uint8Array });
    }
    const session = await huks.initSession(KEY_ALIAS, { properties });
    try {
      const result = await huks.finishSession(session.handle, { properties, inData: input });
      if (!result.outData) throw new Error('凭据加解密失败');
      return result.outData;
    } catch (_) {
      await huks.abortSession(session.handle, {}).catch(() => undefined);
      throw new Error('凭据加解密失败');
    }
  }

  async get(): Promise<string> {
    if (!fs.accessSync(this.path)) return '';
    const file = fs.openSync(this.path, fs.OpenMode.READ_ONLY);
    let serialized: string;
    try {
      const data = new ArrayBuffer(fs.statSync(this.path).size);
      fs.readSync(file.fd, data);
      serialized = new util.TextDecoder().decodeToString(new Uint8Array(data));
    } finally {
      fs.closeSync(file);
    }
    const sealed = JSON.parse(serialized) as SealedCredentials;
    if (sealed.version !== 1) throw new Error('凭据格式不受支持');
    const nonce = this.base64.decodeSync(sealed.nonce);
    const combined = this.base64.decodeSync(sealed.ciphertext);
    if (nonce.length !== 12 || combined.length < 16) throw new Error('凭据格式无效');
    if (!await huks.hasKeyItem(KEY_ALIAS, {})) throw new Error('凭据密钥不可用');
    const bytes = await this.transform(combined.slice(0, -16), nonce, false, combined.slice(-16));
    return new util.TextDecoder().decodeToString(bytes);
  }

  async set(value: string): Promise<void> {
    await this.ensureKey();
    const nonce = cryptoFramework.createRandom().generateRandomSync(12).data;
    const ciphertext = await this.transform(new util.TextEncoder().encodeInto(value), nonce, true);
    const sealed: SealedCredentials = {
      version: 1,
      nonce: this.base64.encodeToStringSync(nonce),
      ciphertext: this.base64.encodeToStringSync(ciphertext)
    };
    const pending = `${this.path}.pending`;
    const file = fs.openSync(pending, fs.OpenMode.CREATE | fs.OpenMode.WRITE_ONLY | fs.OpenMode.TRUNC);
    try {
      fs.writeSync(file.fd, new util.TextEncoder().encodeInto(JSON.stringify(sealed)).buffer);
      fs.fsyncSync(file.fd);
    } finally {
      fs.closeSync(file);
    }
    fs.renameSync(pending, this.path);
  }

  async remove(): Promise<void> {
    if (fs.accessSync(this.path)) fs.unlinkSync(this.path);
  }
}
