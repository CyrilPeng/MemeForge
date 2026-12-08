export function escapeXml(value = '') {
  return String(value).replace(
    /[<>&"']/g,
    (character) =>
      ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[character],
  )
}

// 工作台插画与参考图接口试跑共用的柴犬素材。
export function dogSvg(index = 0, label = '', character = '', framing = 'sticker') {
  const mood = index % 16
  const isCat = /猫/.test(character)
  const isCapybara = /水豚|仓鼠/.test(character)
  const fur = isCat ? '#efab61' : isCapybara ? '#c69d75' : '#edba65'
  const ink = '#493f35'
  const sleepy = [4, 11].includes(mood)
  const surprised = [12].includes(mood)
  const sad = [8, 9].includes(mood)
  const eyes = sleepy
    ? '<path d="M76 94q8 8 16 0m28 0q8 8 16 0" fill="none"/>'
    : sad
      ? '<path d="M77 92l14 4m32 0l14-4" fill="none"/><circle cx="85" cy="101" r="3"/><circle cx="130" cy="101" r="3"/>'
      : [2, 7, 15].includes(mood)
        ? '<path d="M76 99q8-15 17 0m26 0q8-15 17 0" fill="none"/>'
        : '<ellipse cx="85" cy="98" rx="4" ry="6"/><ellipse cx="128" cy="98" rx="4" ry="6"/>'
  const mouth = surprised
    ? '<ellipse cx="108" cy="123" rx="8" ry="10" fill="#765144"/>'
    : sad
      ? '<path d="M100 127q8-8 16 0" fill="none" stroke-width="3"/>'
      : '<path d="M96 120q6 9 12 0q6 9 12 0" fill="none" stroke-width="3"/>'
  const ears = isCapybara
    ? `<circle cx="67" cy="57" r="16" fill="${fur}"/><circle cx="145" cy="57" r="16" fill="${fur}"/>`
    : `<path d="M57 77l6-49q2-9 11-2l27 29M116 55l25-31q7-8 12 2l6 51" fill="${fur}"/><path d="M67 60l4-25 15 22m47-4 13-20 5 27" fill="#f3a593" stroke="none"/>`
  const paws =
    mood === 10
      ? '<path d="M62 144l-23-29q-7-8-14-1q-7 6 0 15l32 37m91-22 20-35q6-10 15-5q10 6 3 16l-29 45" fill="' +
        fur +
        '"/>'
      : '<ellipse cx="64" cy="154" rx="17" ry="21" fill="' +
        fur +
        '" transform="rotate(25 64 154)"/><ellipse cx="151" cy="154" rx="17" ry="21" fill="' +
        fur +
        '" transform="rotate(-25 151 154)"/>'
  let prop = ''
  if ([0, 1, 3, 9].includes(mood))
    prop = `<path d="M65 158h104l-10 38H56z" fill="#a7b7b5"/><path d="M57 196h105" stroke-width="7"/><circle cx="111" cy="176" r="5" fill="#eef4eb" stroke="none"/>`
  if ([6, 14].includes(mood))
    prop =
      '<rect x="80" y="150" width="46" height="38" rx="9" fill="#fff7e4"/><path d="M126 158q22-3 19 12q-2 12-19 9" fill="none"/><path d="M93 141q-5-7 1-13m14 13q-5-7 1-13" fill="none" stroke="#c1a78a" stroke-width="3"/>'
  if (mood === 5)
    prop =
      '<rect x="56" y="148" width="105" height="37" rx="9" fill="#d5e9db"/><path d="M76 161h68m-52 12h36" fill="none" stroke="#4d876a" stroke-width="4"/>'
  if (mood === 7)
    prop =
      '<path d="M170 62c-18-22-42 6 0 30c42-24 18-52 0-30z" fill="#e9939d" stroke="#fff7e4" stroke-width="6"/>'
  if (mood === 8)
    prop =
      '<path d="M72 107q-12 17 0 17q12 0 0-17m68 0q-12 17 0 17q12 0 0-17" fill="#9dc4d8" stroke="none"/>'
  if (mood === 12)
    prop = '<path d="M178 47v20m0 11v3" stroke="#e3a852" stroke-width="7" fill="none"/>'
  if (mood === 13)
    prop = '<path d="M97 153l10 22 11-22" fill="#fff7e4"/><path d="M107 171v19" fill="none"/>'
  if (sleepy)
    prop +=
      '<path d="M167 44h20l-20 19h20m-7-42h15l-15 14h15" stroke="#88a98d" stroke-width="3" fill="none"/>'
  if ([2, 10, 15].includes(mood))
    prop +=
      '<path d="M34 69v13m-6-7h12m135 25v12m-6-6h12" stroke="#d6b466" stroke-width="3" fill="none"/>'
  const caption = label
    ? `<text x="110" y="226" text-anchor="middle" font-family="Microsoft YaHei, PingFang SC, sans-serif" font-weight="800" font-size="25" stroke="white" stroke-width="7" paint-order="stroke" fill="${ink}">${escapeXml(label)}</text>`
    : ''
  const head = `${ears}<path d="M48 92q0-42 59-42q59 0 59 44q1 43-59 47q-58-4-59-49z" fill="${fur}"/><path d="M57 107q3-14 23-10q12 3 26 13q16-13 29-13q23-1 24 16q-12 24-52 24q-41-1-50-30z" fill="#fff5dc" stroke="none"/><g fill="${ink}" stroke-width="3.5">${eyes}<path d="M101 108q7-5 14 0q-6 9-14 0z" stroke="none"/>${mouth}</g><ellipse cx="69" cy="113" rx="9" ry="5" fill="#efb1a0" stroke="none"/><ellipse cx="145" cy="113" rx="9" ry="5" fill="#efb1a0" stroke="none"/>`
  const body = `<path d="M153 177q40-7 26-31q-10-13-19 2" fill="${fur}"/><ellipse cx="108" cy="160" rx="49" ry="43" fill="${fur}"/><ellipse cx="108" cy="165" rx="29" ry="31" fill="#fff5dc" stroke="none"/>`
  const limbs = `<path d="M77 137q29 11 59-1l-2 14q-30 12-57-1z" fill="#8fbba3"/><path d="M128 146l13 17-17 5-5-17" fill="#8fbba3"/>${paws}<ellipse cx="77" cy="197" rx="22" ry="12" fill="#fff5dc"/><ellipse cx="140" cy="197" rx="22" ry="12" fill="#fff5dc"/>`
  return `<svg xmlns="http://www.w3.org/2000/svg" width="240" height="240" viewBox="-10 -5 240 240"><g stroke="${ink}" stroke-width="4.5" stroke-linecap="round" stroke-linejoin="round">${framing === 'head' ? head : body + head + limbs}${framing === 'sticker' ? prop : ''}</g>${caption}</svg>`
}
