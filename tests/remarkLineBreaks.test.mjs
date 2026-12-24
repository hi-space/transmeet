import assert from 'node:assert/strict'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { loadTypeScript } from './helpers/loadTypeScript.mjs'

const { default: remarkLineBreaks } = loadTypeScript('src/lib/remarkLineBreaks.ts')
const render = (markdown) =>
  renderToStaticMarkup(
    createElement(ReactMarkdown, { remarkPlugins: [remarkGfm, remarkLineBreaks] }, markdown)
  ).replace(/\n/g, '')
const cell = (text) => render(`| 주제 | 내용 |\n|---|---|\n| A | ${text} |`).split('<td>')[2].split('</td>')[0]

test('표 칸의 <br>- 항목은 목록이 된다', () => {
  const list = '<ul><li>하나</li><li><strong>둘</strong> 설명</li></ul>'
  assert.equal(cell('- 하나<br>- **둘** 설명'), list)
  assert.equal(cell('• 하나<br>• **둘** 설명'), list)
  assert.equal(cell('- 하나 <br/> - **둘** 설명'), list)
})

test('목록 앞뒤의 일반 줄은 그대로 둔다', () => {
  assert.equal(
    cell('**제목**<br>- 하나<br>- 둘<br>마무리'),
    '<strong>제목</strong><ul><li>하나</li><li>둘</li></ul>마무리'
  )
  assert.equal(cell('첫 줄<br>둘째 줄'), '첫 줄<br/>둘째 줄')
})

test('표 밖의 <br>은 줄바꿈이고, 다른 태그와 코드는 글자로 남는다', () => {
  assert.equal(render('가<br>나'), '<p>가<br/>나</p>')
  assert.equal(render('가 <b>나</b>'), '<p>가 &lt;b&gt;나&lt;/b&gt;</p>')
  assert.equal(render('`<br>`'), '<p><code>&lt;br&gt;</code></p>')
})

test('<br>이 없는 칸은 바뀌지 않는다', () => {
  assert.equal(cell('- 하나'), '- 하나')
})

test('굵은 글씨 안의 <br>도 목록과 함께 처리된다', () => {
  assert.equal(
    cell('**제목<br>부제**<br>- 하나'),
    '<strong>제목<br/>부제</strong><ul><li>하나</li></ul>'
  )
})
