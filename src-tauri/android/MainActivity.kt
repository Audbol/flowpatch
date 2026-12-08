package app.patchbay.controller

import android.content.Context
import android.net.wifi.WifiManager
import android.os.Bundle

// Copied over the generated MainActivity by scripts/android-prepare.sh.
class MainActivity : TauriActivity() {
  private var multicastLock: WifiManager.MulticastLock? = null

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    // Android filters out multicast packets (mDNS discovery, PTP clock) unless an app holds this lock.
    val wifi = applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager
    multicastLock = wifi.createMulticastLock("signalflow").apply {
      setReferenceCounted(false)
      acquire()
    }
  }

  override fun onDestroy() {
    multicastLock?.release()
    super.onDestroy()
  }
}
