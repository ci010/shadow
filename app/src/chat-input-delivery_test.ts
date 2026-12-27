import assert from 'node:assert/strict'
import { test } from 'node:test'
import { imageFailureLabel, mergeInputDelivery } from './chat-input-delivery.ts'
import { i18n } from './i18n.ts'
import { reconcileTimelineKeys } from './conversation-timeline.ts'

test('Main queue and steer status win over a racing history read, then one normal bubble remains', () => {
  const saved = { role: 'user', content: 'same text', timestamp: 'saved', requestId: 'steer', timelineKey: undefined as string | undefined, delivery: undefined as string | undefined }
  const independent = { ...saved, requestId: 'different' }
  const steer = { ...saved, timestamp: 'pending', timelineKey: 'bubble', delivery: 'steer' }
  const queue = { ...steer, requestId: 'queue', delivery: 'queue' }
  assert.deepEqual(mergeInputDelivery([independent, saved], [steer, queue], []), [independent, steer, queue])
  const settled = mergeInputDelivery([independent, saved], [queue], [steer, queue])
  assert.deepEqual(settled, [independent, saved, queue])
  assert.equal(reconcileTimelineKeys(settled, [steer, queue])[1].timelineKey, 'bubble')
})

test('failed and unconfirmed submissions remain distinct without guessing a text match', () => {
  const failed = { role: 'user', content: 'same text', requestId: 'failed', delivery: 'failed' }
  const uncertain = { ...failed, requestId: undefined, delivery: 'unconfirmed' }
  const saved = { ...failed, requestId: 'different', delivery: undefined }
  const inMemoryHistory = { ...failed, delivery: undefined }
  assert.deepEqual(mergeInputDelivery([saved, inMemoryHistory], undefined, [failed, uncertain]), [saved, failed, uncertain])
})

test('queue A keeps its identity as steer B moves into history ahead of it', () => {
  const a = { role: 'user', requestId: 'a', content: 'same', delivery: 'queue', timelineKey: 'row-a' }
  const b = { ...a, requestId: 'b', delivery: 'steer', timelineKey: 'row-b' }
  const saved = { ...b, delivery: undefined, timelineKey: undefined }
  const previous = [a, b]
  const waiting = mergeInputDelivery<typeof a | typeof saved>([saved], [a, b], previous)
  assert.deepEqual(waiting, previous)
  const rows = reconcileTimelineKeys(mergeInputDelivery<typeof a | typeof saved>([saved], [a], waiting), waiting)
  assert.deepEqual(rows.map(row => [row.requestId, row.delivery, row.timelineKey]), [
    ['b', undefined, 'row-b'], ['a', 'queue', 'row-a'],
  ])
})

test('delivery image failures identify the one-based image and localize the recovery advice', t => {
  const locale = i18n.global.locale.value
  t.after(() => { i18n.global.locale.value = locale })
  i18n.global.locale.value = 'en'
  assert.match(imageFailureLabel({ index: 3, reason: 'convert' }), /^Chat image #3: conversion failed/)
  i18n.global.locale.value = 'zh-CN'
  assert.match(imageFailureLabel({ index: 3, reason: 'convert' }), /第 3 张图片转换失败/)
  assert.match(imageFailureLabel({ index: 2, reason: 'invalid' }), /无法读取第 2 张图片/)
})
