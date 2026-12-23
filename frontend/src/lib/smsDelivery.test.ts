import { describe, it, expect } from 'vitest'
import { skippedLabelKey, smsDeliveryTone } from './smsDelivery'

describe('smsDeliveryTone', () => {
  it('delivered when gateway confirms delivery', () => {
    expect(smsDeliveryTone({ status: 'sent', delivery_state: 'Delivered' })).toBe('delivered')
  })
  it('failed when SIM reported a failure even though send was accepted', () => {
    expect(smsDeliveryTone({ status: 'sent', delivery_state: 'Failed' })).toBe('failed')
  })
  it('failed when the gateway never accepted the send', () => {
    expect(smsDeliveryTone({ status: 'failed', delivery_state: null })).toBe('failed')
  })
  it('sent once the gateway accepts it, even if delivery is never reported', () => {
    expect(smsDeliveryTone({ status: 'sent', delivery_state: null })).toBe('sent')
    expect(smsDeliveryTone({ status: 'sent', delivery_state: 'Sent' })).toBe('sent')
  })
  it('sending, never sent, while it waits for the gateway', () => {
    expect(smsDeliveryTone({ status: 'queued', delivery_state: null })).toBe('sending')
  })
  it('reads the WhatsApp spelling of each delivery state', () => {
    expect(smsDeliveryTone({ status: 'sent', delivery_state: 'read' })).toBe('delivered')
    expect(smsDeliveryTone({ status: 'sent', delivery_state: 'failed' })).toBe('failed')
  })
  it('skipped, never failed or sending, when the message was not attempted', () => {
    expect(smsDeliveryTone({ status: 'skipped', delivery_state: null })).toBe('skipped')
  })
})

describe('skippedLabelKey', () => {
  it('names why the message was not sent', () => {
    expect(skippedLabelKey('default_off')).toBe('notify.skipped.defaultOff')
    expect(skippedLabelKey('user_off')).toBe('notify.skipped.userOff')
    expect(skippedLabelKey(null)).toBe('notify.skipped.generic')
  })
})
