/**
 * Creates a debounced version of the provided function.
 * The debounced function delays invoking `func` until after `wait` milliseconds have elapsed
 * since the last time the debounced function was called.
 *
 * Options:
 *   - leading (boolean): if true, `func` is invoked on the leading edge of the timeout.
 *   - trailing (boolean): if true (default), `func` is invoked on the trailing edge.
 *
 * @param {Function} func The function to debounce.
 * @param {number} wait The number of milliseconds to delay.
 * @param {Object} [options] Optional configuration.
 * @param {boolean} [options.leading=false] Invoke on the leading edge.
 * @param {boolean} [options.trailing=true] Invoke on the trailing edge.
 * @returns {Function} A new debounced function.
 */
function debounce(func, wait, options = {}) {
  if (typeof func !== 'function') {
    throw new TypeError('Expected a function');
  }
  const { leading = false, trailing = true } = options;
  let timeoutId = null;
  let lastArgs = null;
  let lastThis = null;
  let result;
  let lastCallTime = null;

  const invokeFunc = () => {
    result = func.apply(lastThis, lastArgs);
    lastThis = lastArgs = null;
    return result;
  };

  const startTimer = (pendingFunc, delay) => {
    timeoutId = setTimeout(pendingFunc, delay);
  };

  const leadingEdge = (time) => {
    // Reset any existing timer.
    timeoutId = null;
    if (leading) {
      return invokeFunc();
    }
    // If not leading, just start timer for trailing.
    startTimer(timerExpired, wait);
  };

  const remainingWait = (time) => {
    const timeSinceLastCall = time - lastCallTime;
    const timeWaiting = wait - timeSinceLastCall;
    return timeWaiting;
  };

  const timerExpired = () => {
    const time = Date.now();
    if (trailing && lastArgs) {
      return trailingEdge(time);
    }
    timeoutId = null;
  };

  const trailingEdge = (time) => {
    timeoutId = null;
    if (trailing && lastArgs) {
      return invokeFunc();
    }
    lastThis = lastArgs = null;
    return result;
  };

  const debounced = function (...args) {
    const time = Date.now();
    const isInvoking = leading && timeoutId === null;

    lastArgs = args;
    lastThis = this;
    lastCallTime = time;

    if (timeoutId) {
      clearTimeout(timeoutId);
    }

    if (isInvoking) {
      // Leading edge call.
      result = invokeFunc();
    }

    if (!timeoutId) {
      startTimer(timerExpired, wait);
    }

    return result;
  };

  debounced.cancel = () => {
    if (timeoutId) {
      clearTimeout(timeoutId);
    }
    timeoutId = lastArgs = lastThis = null;
  };

  debounced.flush = () => {
    if (timeoutId) {
      clearTimeout(timeoutId);
      if (lastArgs) {
        return invokeFunc();
      }
    }
    return result;
  };

  return debounced;
}

export default debounce;
