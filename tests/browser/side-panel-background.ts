import { getNativeMethod as nativeMethod } from '../../src/internal/browser'
import { startSidePanelBackground } from '../../src/side-panel'

// Publishes onOpened / onClosed to the test page in every browser.
startSidePanelBackground()
void nativeMethod(
  'tabs',
  'create',
)?.({
  url: String(nativeMethod('runtime', 'getURL')?.('test.html')),
})
