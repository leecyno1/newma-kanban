export const h = (type, props, ...kids) => ({ type, props, kids })
export const createElement = h
export const Fragment = 'Fragment'
export const useState = init => [typeof init === 'function' ? init() : init, () => {}]
export const useEffect = () => {}
export const useCallback = f => f
export const useMemo = f => f()
export default { createElement: h, Fragment, useState, useEffect, useCallback, useMemo }
