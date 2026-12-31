/**
 * Opening the page with the phone itself (WebAuthn): fingerprint, face or phone PIN.
 * This browser remembers only the name of the key. The key and the fingerprint
 * stay inside the phone.
 */
import { portal, PortalError } from './api'
import * as session from './session'

const NAME = 'gssg.me.key'

export function rememberedPhone(): string | null {
  try {
    return localStorage.getItem(NAME)
  } catch {
    return null
  }
}
export function forgetPhone(which?: string | null): void {
  try {
    if (which !== undefined && localStorage.getItem(NAME) !== which) return
    localStorage.removeItem(NAME)
  } catch {
    // Nothing was remembered.
  }
}

export async function phoneCanDoIt(): Promise<boolean> {
  try {
    return await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable()
  } catch {
    return false
  }
}

function toBytes(text: string): Uint8Array<ArrayBuffer> {
  const raw = atob(text.replace(/-/g, '+').replace(/_/g, '/'))
  return Uint8Array.from(raw, (ch) => ch.charCodeAt(0))
}
function toText(buffer: ArrayBuffer): string {
  let raw = ''
  for (const byte of new Uint8Array(buffer)) raw += String.fromCharCode(byte)
  return btoa(raw).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/** The person closed the phone's question, or it timed out: not an error to explain. */
function cancelled(error: unknown): boolean {
  return error instanceof DOMException && (error.name === 'NotAllowedError' || error.name === 'AbortError')
}

type Named = { id: string; type: 'public-key' }

/** Set this phone up. False when the person changed their mind. */
export async function setUpPhone(): Promise<boolean> {
  const mark = session.sessionMarker()
  const { options } = await portal.phoneOptions()
  if (!session.isCurrentMarker(mark)) return false
  const o = options as unknown as PublicKeyCredentialCreationOptionsJSON
  let made: PublicKeyCredential | null
  try {
    made = (await navigator.credentials.create({
      publicKey: {
        rp: o.rp,
        challenge: toBytes(o.challenge),
        user: { ...o.user, id: toBytes(o.user.id) },
        pubKeyCredParams: o.pubKeyCredParams,
        authenticatorSelection: o.authenticatorSelection,
        timeout: o.timeout,
        attestation: 'none',
      },
    })) as PublicKeyCredential | null
  } catch (error) {
    if (cancelled(error)) return false
    throw new PortalError(0, 'PORTAL_PHONE_FAILED')
  }
  if (!made || !session.isCurrentMarker(mark)) return false
  const answer = made.response as AuthenticatorAttestationResponse
  await portal.addPhone({
    id: made.id,
    rawId: toText(made.rawId),
    type: made.type,
    response: {
      clientDataJSON: toText(answer.clientDataJSON),
      attestationObject: toText(answer.attestationObject),
    },
  })
  if (!session.isCurrentMarker(mark)) return false
  try {
    localStorage.setItem(NAME, made.id)
  } catch {
    // Private browsing: the key works, but this browser will ask for a code next time.
  }
  return true
}

/** Open the page with this phone. False when the person changed their mind. */
export async function unlockWithPhone(name: string, current: () => boolean): Promise<boolean> {
  const { options } = await portal.unlockOptions(name)
  if (!current()) return false
  const o = options as unknown as PublicKeyCredentialRequestOptionsJSON
  let used: PublicKeyCredential | null
  try {
    used = (await navigator.credentials.get({
      publicKey: {
        challenge: toBytes(o.challenge),
        rpId: o.rpId,
        timeout: o.timeout,
        userVerification: 'required',
        allowCredentials: ((o.allowCredentials ?? []) as Named[]).map(({ id, type }) => ({ id: toBytes(id), type })),
      },
    })) as PublicKeyCredential | null
  } catch (error) {
    if (cancelled(error)) return false
    throw new PortalError(0, 'PORTAL_PHONE_FAILED')
  }
  if (!used || !current()) return false
  const answer = used.response as AuthenticatorAssertionResponse
  try {
    await portal.unlock({
      id: used.id,
      rawId: toText(used.rawId),
      type: used.type,
      response: {
        clientDataJSON: toText(answer.clientDataJSON),
        authenticatorData: toText(answer.authenticatorData),
        signature: toText(answer.signature),
        userHandle: answer.userHandle ? toText(answer.userHandle) : null,
      },
    }, current)
  } catch (error) {
    if (error instanceof PortalError && error.code === 'PORTAL_PHONE_UNKNOWN') forgetPhone(name)
    throw error
  }
  return true
}
