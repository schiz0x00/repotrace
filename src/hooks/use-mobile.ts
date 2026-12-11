import * as React from "react"

const MOBILE_BREAKPOINT = 768

export function useIsMobile() {
  // Start false like the server render: reading `window` in the initializer
  // would make the first client render (mobile) differ from the SSR markup
  // (desktop) and trip a hydration mismatch.
  const [isMobile, setIsMobile] = React.useState(false)

  React.useEffect(() => {
    const mql = window.matchMedia(`(max-width: ${MOBILE_BREAKPOINT - 1}px)`)
    const onChange = () => {
      setIsMobile(window.innerWidth < MOBILE_BREAKPOINT)
    }
    onChange()
    mql.addEventListener("change", onChange)
    return () => mql.removeEventListener("change", onChange)
  }, [])

  return isMobile
}
