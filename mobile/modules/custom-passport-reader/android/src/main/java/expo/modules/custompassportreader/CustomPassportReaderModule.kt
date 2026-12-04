/*
 * This file is a derived work based on 
 * https://github.com/tananaev/passport-reader/blob/master/app/src/main/java/com/tananaev/passportreader/MainActivity.kt
 * Below is the original license:
 * Copyright 2016 - 2022 Anton Tananaev (anton.tananaev@gmail.com)
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

package expo.modules.custompassportreader

import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.Promise
import expo.modules.core.interfaces.ReactActivityLifecycleListener

import android.annotation.SuppressLint
import android.app.PendingIntent
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.nfc.NfcAdapter
import android.nfc.Tag
import android.nfc.tech.IsoDep
import android.os.AsyncTask
import android.util.Base64
import android.util.Log
import android.app.Activity;

import com.gemalto.jp2.JP2Decoder
import org.jnbis.WsqDecoder
import net.sf.scuba.smartcards.CardService
import org.apache.commons.io.IOUtils

import org.bouncycastle.asn1.ASN1InputStream
import org.bouncycastle.jce.provider.BouncyCastleProvider
import org.bouncycastle.asn1.cms.ContentInfo
import org.bouncycastle.asn1.cms.SignedData
import org.bouncycastle.asn1.ASN1Primitive
import org.bouncycastle.asn1.ASN1Sequence
import org.bouncycastle.asn1.ASN1Set
import org.bouncycastle.asn1.ASN1TaggedObject;
import org.bouncycastle.asn1.icao.DataGroupHash;
import org.bouncycastle.asn1.icao.LDSSecurityObject;
import org.bouncycastle.asn1.x509.Certificate
import org.bouncycastle.jce.spec.ECNamedCurveSpec
import org.bouncycastle.jce.interfaces.ECPublicKey

import org.jmrtd.BACKey
import org.jmrtd.BACKeySpec
import org.jmrtd.PassportService
import org.jmrtd.lds.CardAccessFile
import org.jmrtd.lds.ChipAuthenticationPublicKeyInfo
import org.jmrtd.lds.PACEInfo
import org.jmrtd.lds.SODFile
import org.jmrtd.lds.SecurityInfo
import org.jmrtd.lds.icao.DG14File
import org.jmrtd.lds.icao.DG1File
import org.jmrtd.lds.icao.DG2File
import org.jmrtd.lds.iso19794.FaceImageInfo

import org.json.JSONObject

import java.io.ByteArrayInputStream
import java.io.DataInputStream
import java.io.InputStream
import java.io.IOException
// import java.io.FileOutputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.security.KeyStore
import java.security.MessageDigest
import java.security.Signature
import java.security.cert.CertPathValidator
import java.security.cert.CertificateFactory
import java.security.cert.PKIXParameters
import java.security.cert.X509Certificate
import java.security.spec.MGF1ParameterSpec
import java.security.spec.PSSParameterSpec
// import java.text.ParseException
import java.security.interfaces.RSAPublicKey
// import java.text.SimpleDateFormat
import java.util.*
import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.security.PublicKey
// import java.security.spec.X509EncodedKeySpec
// import javax.crypto.Cipher

import com.google.gson.Gson;

import androidx.core.os.bundleOf

object Messages {
  const val SCANNING = "Scanning....."
  const val STOP_MOVING = "Stop moving....." 
  const val AUTH = "Auth....."
  const val COMPARING = "Comparing....."
  const val COMPLETED = "Scanning completed"
  const val RESET = ""
}

class Response(json: String) : JSONObject(json) {
  val type: String? = this.optString("type")
  val data = this.optJSONArray("data")
    ?.let { 0.until(it.length()).map { i -> it.optJSONObject(i) } } // returns an array of JSONObject
    ?.map { Foo(it.toString()) } // transforms each JSONObject of the array into Foo
}

class Foo(json: String) : JSONObject(json) {
  val id = this.optInt("id")
  val title: String? = this.optString("title")
}

class CustomPassportReaderModule : Module(), ReactActivityLifecycleListener {
  private var scanPromise: Promise? = null
  private var mrzKey: String? = null
  private var myCurrentActivity: Activity? = null
  
  data class Data(val id: String, val digest: String, val signature: String, val publicKey: String)

  data class PassportData(
    val dg1File: DG1File,
    val dg2File: DG2File,
    val sodFile: SODFile
  )
  
  // interface DataCallback {
  //   fun onDataReceived(data: String)
  // }
  
  private fun resetState() {
    // Log.d("moooo", "resetState")
    scanPromise = null
    mrzKey = null
  }

  // Each module class must implement the definition function. The definition consists of components
  // that describes the module's functionality and behavior.
  // See https://docs.expo.dev/modules/module-api for more details about available components.
  override fun definition() = ModuleDefinition {
    // Sets the name of the module that JavaScript code will use to refer to the module. Takes a string as an argument.
    // Can be inferred from module's class name, but it's recommended to set it explicitly for clarity.
    // The module will be accessible from `requireNativeModule('CustomPassportReader')` in JavaScript.
    Name("CustomPassportReader")

    // Sets constant properties on the module. Can take a dictionary or a closure that returns a dictionary.
    // Constants(
    //   "PI" to Math.PI
    // )

    // Defines event names that the module can send to JavaScript.
    Events("onMessage") 

    // Where Android extracted this app's native libraries: the only place an
    // app may execute bundled binaries from (the on-device emrtd-cli is
    // shipped there as libemrtd_cli.so).
    Function("getNativeLibraryDir") { ->
      appContext.reactContext?.applicationInfo?.nativeLibraryDir
    }

    // IPv4 addresses of the active network (Wi-Fi / hotspot), so a page on
    // the same network can connect to the app's socket server directly when
    // mDNS ("<request>.local") does not resolve.
    Function("getLocalIpAddresses") { ->
      val cm = appContext.reactContext?.getSystemService(android.content.Context.CONNECTIVITY_SERVICE) as? android.net.ConnectivityManager
      val fromActive = cm?.getLinkProperties(cm.activeNetwork)?.linkAddresses
        ?.mapNotNull { it.address as? java.net.Inet4Address }
        ?.filter { !it.isLoopbackAddress }
        ?.map { it.hostAddress ?: "" } ?: emptyList()
      val fromInterfaces = try {
        java.util.Collections.list(java.net.NetworkInterface.getNetworkInterfaces())
          .filter { it.isUp && !it.isLoopback }
          .flatMap { java.util.Collections.list(it.inetAddresses) }
          .filterIsInstance<java.net.Inet4Address>()
          .map { it.hostAddress ?: "" }
      } catch (e: Exception) { emptyList() }
      (fromActive + fromInterfaces).filter { it.isNotEmpty() }.distinct()
    }


    // Defines a JavaScript synchronous function that runs the native code on the JavaScript thread.
    // Function("getMRZKey") { passportNumber: string, dateOfBirth: String, dateOfExpiry: String ->
    //   "Hello world! 👋"
    // }

    Function("stopScan") { ->
      if (scanPromise != null) {
        scanPromise?.reject("E_STOPPED", "Scan has been stopped", null)
      }
      resetState()
    }

    // Defines a JavaScript function that always returns a Promise and whose native code
    // is by default dispatched on the different thread than the JavaScript runtime runs on.
    AsyncFunction("scanPassport") { _mrzKey: String, promise: Promise ->

      eventMessageEmitter(Messages.SCANNING)
      val mNfcAdapter = NfcAdapter.getDefaultAdapter(appContext.reactContext)
      if (mNfcAdapter == null) {
        promise.reject("E_NOT_SUPPORTED", "NFC chip reading not supported", null)
      } else  if (!mNfcAdapter.isEnabled) {
        promise.reject("E_NOT_ENABLED", "NFC chip reading not enabled", null)
      } else if (scanPromise != null) {
        promise.reject("E_ONE_REQ_AT_A_TIME", "Already running a scan", null)
      } else {
        mrzKey = _mrzKey
        scanPromise = promise
        Log.d("CustomPassportReaderModule", "mrzKey set to: " + mrzKey)
      }
    }

    OnActivityEntersForeground {
      // Log.d("mooo", "OnActivityEntersForeground")
      appContext.reactContext?.let {
        // Log.d("mooo", "we have reactContext")
        val mNfcAdapter = NfcAdapter.getDefaultAdapter(it)
        mNfcAdapter?.let {
          // Log.d("mooo", "we have mnfcadapter")
          val activity = appContext.currentActivity
          activity?.let {
            // Log.d("mooo", "we have activity")
            val intent = Intent(it.applicationContext, it.javaClass)
            intent.flags = Intent.FLAG_ACTIVITY_SINGLE_TOP
            val pendingIntent = PendingIntent.getActivity(it, 0, intent, PendingIntent.FLAG_MUTABLE) // PendingIntent.FLAG_UPDATE_CURRENT
            val filter = arrayOf(arrayOf(IsoDep::class.java.name))
            mNfcAdapter.enableForegroundDispatch(it, pendingIntent, null, filter)
          }
        }
      }
    }

    OnActivityEntersBackground {
      // Log.d("mooo", "OnActivityEntersBackground")
      val mNfcAdapter = NfcAdapter.getDefaultAdapter(appContext.reactContext)
      val activity = appContext.currentActivity
      activity?.let {
        // Log.d("mooo", "we have activity")
        mNfcAdapter?.disableForegroundDispatch(it)
      }
    }

    OnNewIntent { intent: Intent ->
      // Log.d("CustomPassportReaderModule", "receiveIntent: " + intent.action)
      if (scanPromise == null) {
        // Log.d("moooo", "Scan promise is null :(")
      } else if (NfcAdapter.ACTION_TECH_DISCOVERED == intent.action) {
        val tag: Tag? = intent.extras?.getParcelable(NfcAdapter.EXTRA_TAG)
        if (tag?.techList?.contains("android.nfc.tech.IsoDep") == true) {
          mrzKey?.let {
            val passportNumber = it.substring(0, 9)
            val birthDate = it.substring(10, 16)
            val expirationDate = it.substring(17, 23)
            if (!passportNumber.isNullOrEmpty() && !birthDate.isNullOrEmpty() && !expirationDate.isNullOrEmpty()) {
              // Log.d("CustomPassportReaderModule", "MRZ key" + passportNumber + " " + birthDate + " " + expirationDate)
              val bacKey: BACKeySpec = BACKey(passportNumber, birthDate, expirationDate)
              ReadTask(IsoDep.get(tag), bacKey).execute()
            }
          }
        }
      }
    }

    OnActivityDestroys {
      // Log.d("mooo", "onDestroy")
      resetState()
    }
  }

  private fun eventMessageEmitter(message: String) {
    // Send an event to JavaScript.
    this@CustomPassportReaderModule.sendEvent("onMessage", bundleOf(
      "message" to message
    ))
  }

  //   appContext.reactContext?.let {
  //     val mNfcAdapter = NfcAdapter.getDefaultAdapter(it)
  //     mNfcAdapter?.let {
  //       val activity = currentActivity
  //       activity?.let {
  //         val intent = Intent(it.applicationContext, it.javaClass)
  //         intent.flags = Intent.FLAG_ACTIVITY_SINGLE_TOP
  //         val pendingIntent = PendingIntent.getActivity(it, 0, intent, PendingIntent.FLAG_MUTABLE) // PendingIntent.FLAG_UPDATE_CURRENT
  //         val filter = arrayOf(arrayOf(IsoDep::class.java.name))
  //         mNfcAdapter.enableForegroundDispatch(it, pendingIntent, null, filter)
  //       }
  //     }
  //   }
  // }

  // override fun onPause(currentActivity: Activity) {
  //   val mNfcAdapter = NfcAdapter.getDefaultAdapter(appContext.reactContext)
  //   mNfcAdapter?.disableForegroundDispatch(currentActivity)
  // }

  // override fun onNewIntent(intent: Intent): Boolean {
  //   Log.d("CustomPassportReaderModule", "receiveIntent: " + intent.action)
  //   if (scanPromise == null) {
  //     Log.d("moooo", "Scan promise is null :(")
  //     return false;
  //   }
  //   if (NfcAdapter.ACTION_TECH_DISCOVERED == intent.action) {
  //     val tag: Tag? = intent.extras?.getParcelable(NfcAdapter.EXTRA_TAG)
  //     if (tag?.techList?.contains("android.nfc.tech.IsoDep") == true) {
  //       mrzKey?.let {
  //         val passportNumber = it.substring(0, 8)
  //         val birthDate = it.substring(9, 15)
  //         val expirationDate = it.substring(16, 22)
  //         if (!passportNumber.isNullOrEmpty() && !birthDate.isNullOrEmpty() && !expirationDate.isNullOrEmpty()) {
  //           val bacKey: BACKeySpec = BACKey(passportNumber, birthDate, expirationDate)
  //           ReadTask(IsoDep.get(tag), bacKey).execute()
  //         }
  //       }
  //     }
  //   }
  //   return true;
  // }

  private fun toBase64(bitmap: Bitmap, quality: Int): String {
    val byteArrayOutputStream = ByteArrayOutputStream()
    bitmap.compress(Bitmap.CompressFormat.JPEG, quality, byteArrayOutputStream)
    val byteArray = byteArrayOutputStream.toByteArray()
    return "data:image/jpeg;base64," + Base64.encodeToString(byteArray, Base64.NO_WRAP)
  }

  private fun decodeImage(mimeType: String, inputStream: InputStream?): Bitmap {
    return if (mimeType.equals("image/jp2", ignoreCase = true) || mimeType.equals(
        "image/jpeg2000",
        ignoreCase = true
      )
    ) {
      JP2Decoder(inputStream).decode()
    } else if (mimeType.equals("image/x-wsq", ignoreCase = true)) {
      val wsqDecoder = WsqDecoder()
      val bitmap = wsqDecoder.decode(inputStream)
      val byteData = bitmap.pixels
      val intData = IntArray(byteData.size)
      for (j in byteData.indices) {
        intData[j] = 0xFF000000.toInt() or
          (byteData[j].toInt() and 0xFF shl 16) or
          (byteData[j].toInt() and 0xFF shl 8) or
          (byteData[j].toInt() and 0xFF)
      }
      Bitmap.createBitmap(
        intData,
        0,
        bitmap.width,
        bitmap.width,
        bitmap.height,
        Bitmap.Config.ARGB_8888
      )
    } else {
      BitmapFactory.decodeStream(inputStream)
    }
  }

  // fun sendDataToJS(passportData: PassportData) {
  //   val gson = Gson()

  //   val dataMap = Arguments.createMap()
  //   dataMap.putString("passportData", gson.toJson(passportData))
  //   // Add all the other fields of the YourDataClass object to the map

  //   reactApplicationContext
  //     .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
  //     .emit("ReadDataTaskCompleted", dataMap)
  // }

  @SuppressLint("StaticFieldLeak")
  private inner class ReadTask(private val isoDep: IsoDep, private val bacKey: BACKeySpec) : AsyncTask<Void?, Void?, Exception?>() {

    private lateinit var dg1File: DG1File
    private lateinit var dg2File: DG2File
    private lateinit var dg14File: DG14File
    private lateinit var sodFile: SODFile
    private var imageBase64: String? = null
    private var bitmap: Bitmap? = null
    private var chipAuthSucceeded = false
    private var passiveAuthSuccess = false
    private var passiveAuthError: String? = null
    private lateinit var dg14Encoded: ByteArray
    // The bytes exactly as read from the chip. The SOD signs hashes of these;
    // JMRTD's getEncoded() re-serializes its parsed objects, which can differ
    // (DG2's biometric templates on UK passports, for example).
    private lateinit var dg1Encoded: ByteArray
    private lateinit var dg2Encoded: ByteArray
    private lateinit var sodEncoded: ByteArray

    override fun doInBackground(vararg params: Void?): Exception? {
      try {
        eventMessageEmitter(Messages.STOP_MOVING)
        isoDep.timeout = 10000
        Log.e("MY_LOGS", "This should obvsly log")
        val cardService = CardService.getInstance(isoDep)
        Log.e("MY_LOGS", "cardService gotten")
        cardService.open()
        Log.e("MY_LOGS", "cardService opened")
        val service = PassportService(
          cardService,
          PassportService.NORMAL_MAX_TRANCEIVE_LENGTH,
          PassportService.DEFAULT_MAX_BLOCKSIZE,
          false,
          false,
        )
        Log.e("MY_LOGS", "service gotten")
        service.open()
        Log.e("MY_LOGS", "service opened")
        /*
        var paceSucceeded = false
        try {
          Log.e("MY_LOGS", "trying to get cardAccessFile...")
          val cardAccessFile = CardAccessFile(service.getInputStream(PassportService.EF_CARD_ACCESS))
          Log.e("MY_LOGS", "cardAccessFile: ${cardAccessFile}")

          val securityInfoCollection = cardAccessFile.securityInfos
          for (securityInfo: SecurityInfo in securityInfoCollection) {
            if (securityInfo is PACEInfo) {
              Log.e("MY_LOGS", "trying PACE...")
              service.doPACE(
                bacKey,
                securityInfo.objectIdentifier,
                PACEInfo.toParameterSpec(securityInfo.parameterId),
                null,
              )
              Log.e("MY_LOGS", "PACE succeeded")
              paceSucceeded = true
            }
          }
        } catch (e: Exception) {
          Log.w("MY_LOGS", e)
        }
        Log.e("MY_LOGS", "Sending select applet command with paceSucceeded: ${paceSucceeded}") // this is false so PACE doesn't succeed
        service.sendSelectApplet(paceSucceeded)
        if (!paceSucceeded) {
          try {
            Log.e("MY_LOGS", "trying to get EF_COM...")
            service.getInputStream(PassportService.EF_COM).read()
          } catch (e: Exception) {
            Log.e("MY_LOGS", "doing BAC")
            service.doBAC(bacKey) // <======================== error happens here
            Log.e("MY_LOGS", "BAC done")
          }
        }
         */
        service.sendSelectApplet(false)
        service.doBAC(bacKey)

        
        dg1Encoded = IOUtils.toByteArray(service.getInputStream(PassportService.EF_DG1))
        dg1File = DG1File(ByteArrayInputStream(dg1Encoded))
        dg2Encoded = IOUtils.toByteArray(service.getInputStream(PassportService.EF_DG2))
        dg2File = DG2File(ByteArrayInputStream(dg2Encoded))
        sodEncoded = IOUtils.toByteArray(service.getInputStream(PassportService.EF_SOD))
        sodFile = SODFile(ByteArrayInputStream(sodEncoded))
        
        // val gson = Gson()
        // Log.d("CustomPassportReaderModule", "============FIRST CONSOLE LOG=============")
        // Log.d("CustomPassportReaderModule", "dg1File: " + gson.toJson(dg1File))
        // Log.d("CustomPassportReaderModule", "dg2File: " + gson.toJson(dg2File))
        // Log.d("CustomPassportReaderModule", "sodFile.docSigningCertificate: ${sodFile.docSigningCertificate}")
        // Log.d("CustomPassportReaderModule", "publicKey: ${sodFile.docSigningCertificate.publicKey}")
        // Log.d("CustomPassportReaderModule", "publicKey: ${sodFile.docSigningCertificate.publicKey.toString()}")
        // Log.d("CustomPassportReaderModule", "publicKey: ${sodFile.docSigningCertificate.publicKey.format}")
        // Log.d("CustomPassportReaderModule", "publicKey: ${Base64.encodeToString(sodFile.docSigningCertificate.publicKey.encoded, Base64.DEFAULT)}")
        // Log.d("CustomPassportReaderModule", "sodFile.docSigningCertificate: ${gson.toJson(sodFile.docSigningCertificate)}")
        // Log.d("CustomPassportReaderModule", "sodFile.dataGroupHashes: ${sodFile.dataGroupHashes}")
        // Log.d("CustomPassportReaderModule", "sodFile.dataGroupHashes: ${gson.toJson(sodFile.dataGroupHashes)}")
        // Log.d("CustomPassportReaderModule", "concatenated: $concatenated")
        // Log.d("CustomPassportReaderModule", "concatenated: ${gson.toJson(concatenated)}")
        // Log.d("CustomPassportReaderModule", "concatenated: ${gson.toJson(concatenated.joinToString("") { "%02x".format(it) })}")
        // Log.d("CustomPassportReaderModule", "sodFile.eContent: ${sodFile.eContent}")
        // Log.d("CustomPassportReaderModule", "sodFile.eContent: ${gson.toJson(sodFile.eContent)}")
        // Log.d("CustomPassportReaderModule", "sodFile.eContent: ${gson.toJson(sodFile.eContent.joinToString("") { "%02x".format(it) })}")
        // Log.d("CustomPassportReaderModule", "sodFile.encryptedDigest: ${sodFile.encryptedDigest}")
        // Log.d("CustomPassportReaderModule", "sodFile.encryptedDigest: ${gson.toJson(sodFile.encryptedDigest)}")
        // Log.d("CustomPassportReaderModule", "sodFile.encryptedDigest: ${gson.toJson(sodFile.encryptedDigest.joinToString("") { "%02x".format(it) })}")
        // var id = passportNumberView.text.toString()
        // try {
        //     postData(id, sodFile.eContent.joinToString("") { "%02x".format(it) }, sodFile.encryptedDigest.joinToString("") { "%02x".format(it) }, sodFile.docSigningCertificate.publicKey.toString())
        // } catch (e: IOException) {
        //     e.printStackTrace()
        // }
        // Log.d("CustomPassportReaderModule", "============LET'S VERIFY THE SIGNATURE=============")
        eventMessageEmitter(Messages.AUTH)
        doChipAuth(service)
        doPassiveAuth()
        // Fail closed: never hand back passport data whose SOD signature does
        // not chain to a CSCA in masterList.pem.
        if (!passiveAuthSuccess) {
          throw SecurityException("Passive authentication failed: ${passiveAuthError ?: "unknown reason"}")
        }

        // Log.d("CustomPassportReaderModule", "============SIGNATURE VERIFIED=============")
        // sendDataToJS(PassportData(dg1File, dg2File, sodFile))
        // Log.d("CustomPassportReaderModule", "============DATA SENT TO JS=============")

        val allFaceImageInfo: MutableList<FaceImageInfo> = ArrayList()
        dg2File.faceInfos.forEach {
          allFaceImageInfo.addAll(it.faceImageInfos)
        }
        if (allFaceImageInfo.isNotEmpty()) {
          val faceImageInfo = allFaceImageInfo.first()
          val imageLength = faceImageInfo.imageLength
          val dataInputStream = DataInputStream(faceImageInfo.imageInputStream)
          val buffer = ByteArray(imageLength)
          dataInputStream.readFully(buffer, 0, imageLength)
          val inputStream: InputStream = ByteArrayInputStream(buffer, 0, imageLength)
          bitmap = decodeImage(faceImageInfo.mimeType, inputStream)
          imageBase64 = Base64.encodeToString(buffer, Base64.DEFAULT)
        }
      } catch (e: Exception) {
        eventMessageEmitter(Messages.RESET)
        return e
      }
      return null
    }

    private fun doChipAuth(service: PassportService) {
      try {
        val dg14In = service.getInputStream(PassportService.EF_DG14)
        dg14Encoded = IOUtils.toByteArray(dg14In)
        val dg14InByte = ByteArrayInputStream(dg14Encoded)
        dg14File = DG14File(dg14InByte)
        val dg14FileSecurityInfo = dg14File.securityInfos
        /* LET'S NOT TRY ANY CHIP AUTH EITHER BUT STILL READ DG14
        for (securityInfo: SecurityInfo in dg14FileSecurityInfo) {
          if (securityInfo is ChipAuthenticationPublicKeyInfo) {
            service.doEACCA(
              securityInfo.keyId,
              ChipAuthenticationPublicKeyInfo.ID_CA_ECDH_AES_CBC_CMAC_256,
              securityInfo.objectIdentifier,
              securityInfo.subjectPublicKey,
            )
            chipAuthSucceeded = true
          }
        }
        */
      } catch (e: Exception) {
        Log.w("CustomPassportReaderModule", e)
      }
    }

    private fun doPassiveAuth() {
      try {
        Log.d("CustomPassportReaderModule", "Starting passive authentication...")
        val digest = MessageDigest.getInstance(sodFile.digestAlgorithm)
        Log.d("CustomPassportReaderModule", "Using digest algorithm: ${sodFile.digestAlgorithm}")

        
        val dataHashes = sodFile.dataGroupHashes
        
        eventMessageEmitter("Reading DG14.....")
        val dg14Hash = if (chipAuthSucceeded) digest.digest(dg14Encoded) else ByteArray(0)
        eventMessageEmitter("Reading DG1.....")
        val dg1Hash = digest.digest(dg1Encoded)
        eventMessageEmitter("Reading DG2.....")
        val dg2Hash = digest.digest(dg2Encoded)
        
        // val gson = Gson()
        // Log.d("CustomPassportReaderModule", "dataHashes " + gson.toJson(dataHashes))
        // val hexMap = sodFile.dataGroupHashes.mapValues { (_, value) ->
        //     value.joinToString("") { "%02x".format(it) }
        // }
        // Log.d("CustomPassportReaderModule", "hexMap: ${gson.toJson(hexMap)}")
        // Log.d("CustomPassportReaderModule", "concatenated: $concatenated")
        // Log.d("CustomPassportReaderModule", "concatenated: ${gson.toJson(concatenated)}")
        // Log.d("CustomPassportReaderModule", "concatenated: ${gson.toJson(concatenated.joinToString("") { "%02x".format(it) })}")
        // Log.d("CustomPassportReaderModule", "dg1File.encoded " + gson.toJson(dg1File.encoded))
        // Log.d("CustomPassportReaderModule", "dg1File.encoded.joinToString " + gson.toJson(dg1File.encoded.joinToString("") { "%02x".format(it) }))
        // Log.d("CustomPassportReaderModule", "dg1Hash " + gson.toJson(dg1Hash))
        // Log.d("CustomPassportReaderModule", "dg1Hash.joinToString " + gson.toJson(dg1Hash.joinToString("") { "%02x".format(it) }))
        // Log.d("CustomPassportReaderModule", "dg2File.encoded " + gson.toJson(dg2File.encoded))
        // Log.d("CustomPassportReaderModule", "dg2File.encoded.joinToString " + gson.toJson(dg2File.encoded.joinToString("") { "%02x".format(it) }))
        // Log.d("CustomPassportReaderModule", "dg2Hash " + gson.toJson(dg2Hash))
        // Log.d("CustomPassportReaderModule", "dg2HashjoinToString " + gson.toJson(dg2Hash.joinToString("") { "%02x".format(it) }))

        Log.d("CustomPassportReaderModule", "Comparing data group hashes...")
        eventMessageEmitter(Messages.COMPARING)
        val mismatched = listOfNotNull(
          if (Arrays.equals(dg1Hash, dataHashes[1])) null else "DG1",
          if (Arrays.equals(dg2Hash, dataHashes[2])) null else "DG2",
          if (!chipAuthSucceeded || Arrays.equals(dg14Hash, dataHashes[14])) null else "DG14",
        )
        if (mismatched.isEmpty()) {

          Log.d("CustomPassportReaderModule", "Data group hashes match.")

          var masterListStream: InputStream? = null
          appContext.reactContext?.let {
            masterListStream = it.getApplicationContext().getAssets().open("masterList.pem")
          }
          if (masterListStream == null) {
            Log.w("CustomPassportReaderModule", "Failed to open masterList.pem")
            scanPromise?.let {
              it.reject("E_NO_REACT_CONTEXT", "Failed to open masterList.pem", null)
            }
            return
          }

          // masterList.pem holds the CSCA certificates as concatenated PEM (the same
          // file iOS and emrtd-cli read). Use the
          // full BouncyCastle provider: Android's built-in "BC" is a stripped copy
          // without brainpool curves or explicit EC parameters, which many CSCAs use.
          val bc = BouncyCastleProvider()
          val cf = CertificateFactory.getInstance("X.509", bc)
          val keystore = KeyStore.getInstance(KeyStore.getDefaultType())
          keystore.load(null, null)
          val cscaCerts = masterListStream!!.use { cf.generateCertificates(it) }
          cscaCerts.forEachIndexed { i, cert -> keystore.setCertificateEntry("csca$i", cert) }
          Log.d("CustomPassportReaderModule", "Loaded ${cscaCerts.size} CSCA certificates")
          if (cscaCerts.isEmpty()) {
            throw IllegalStateException("masterList.pem has no CSCA certificates")
          }

          val docSigningCertificates = sodFile.docSigningCertificates
          Log.d("CustomPassportReaderModule", "Checking document signing certificates for validity...")
          for (docSigningCertificate: X509Certificate in docSigningCertificates) {
            docSigningCertificate.checkValidity()
            Log.d("CustomPassportReaderModule", "Certificate: ${docSigningCertificate.subjectDN} is valid.")
          }

          // re-parse with the same provider so path validation sees BC certificates
          val dscs = docSigningCertificates.map { cf.generateCertificate(ByteArrayInputStream(it.encoded)) as X509Certificate }
          val cp = cf.generateCertPath(dscs)
          val pkixParameters = PKIXParameters(keystore)
          pkixParameters.isRevocationEnabled = false
          val cpv = CertPathValidator.getInstance("PKIX", bc)
          Log.d("CustomPassportReaderModule", "Validating certificate path...")
          cpv.validate(cp, pkixParameters)
          val sign = sodSignatureVerifier(sodFile.digestEncryptionAlgorithm, sodFile.signerInfoDigestAlgorithm, bc)
          sign.initVerify(sodFile.docSigningCertificate)
          sign.update(sodFile.eContent)

          passiveAuthSuccess = sign.verify(sodFile.encryptedDigest)
          if (!passiveAuthSuccess) passiveAuthError = "SOD signature does not verify"
          Log.d("CustomPassportReaderModule", "Passive authentication success: $passiveAuthSuccess")
        } else {
          passiveAuthError = "${mismatched.joinToString()} hash does not match the SOD (${sodFile.digestAlgorithm})"
        }
      } catch (e: Exception) {
        passiveAuthSuccess = false
        passiveAuthError = "${e.javaClass.simpleName}: ${e.message}"
        eventMessageEmitter(Messages.RESET)
        Log.w("CustomPassportReaderModule", "Exception in passive authentication", e)
      }
    }

    // Signature for the SOD, from the SOD's own SignerInfo algorithms (not the
    // DSC certificate's, which is how the CSCA signed the DSC). Only ICAO 9303
    // algorithms with SHA-2 are accepted.
    private fun sodSignatureVerifier(encAlg: String, digestAlg: String, bc: java.security.Provider): Signature {
      val hash = digestAlg.uppercase().replace("-", "")
      require(hash in setOf("SHA224", "SHA256", "SHA384", "SHA512")) { "unsupported SOD digest $digestAlg" }
      val enc = encAlg.uppercase()
      return when {
        enc.contains("PSS") -> {
          val jHash = "SHA-" + hash.removePrefix("SHA")
          val saltLen = hash.removePrefix("SHA").toInt() / 8
          Signature.getInstance("${hash}withRSA/PSS", bc).apply {
            setParameter(PSSParameterSpec(jHash, "MGF1", MGF1ParameterSpec(jHash), saltLen, 1))
          }
        }
        enc.endsWith("RSA") -> Signature.getInstance("${hash}withRSA", bc)
        enc.endsWith("ECDSA") || enc == "EC" -> Signature.getInstance("${hash}withECDSA", bc)
        else -> throw IllegalArgumentException("unsupported SOD signature algorithm $encAlg")
      }
    }

    override fun onPostExecute(result: Exception?) {
      if (scanPromise == null) return

      if (result != null) {
        // Log.w("CustomPassportReaderModule", exceptionStack(result))
        if (result is IOException) {
          scanPromise?.reject("E_SCAN_FAILED_DISCONNECT", "Lost connection to chip on card", result)
        } else {
          scanPromise?.reject("E_SCAN_FAILED", result.message, result)
        }

        resetState()
        return
      }

      val mrzInfo = dg1File.mrzInfo

      val dump = mutableMapOf<String, String>(
        "DG1" to  Base64.encodeToString(dg1Encoded, Base64.NO_WRAP),
        "DG2" to Base64.encodeToString(dg2Encoded, Base64.NO_WRAP),
        "SOD" to Base64.encodeToString(sodEncoded, Base64.NO_WRAP),
      )
      if (::dg14Encoded.isInitialized) dump["DG14"] = Base64.encodeToString(dg14Encoded, Base64.NO_WRAP)

      val gson = Gson()

      // val signedDataField = SODFile::class.java.getDeclaredField("signedData")
      // signedDataField.isAccessible = true
      
    //   val signedData = signedDataField.get(sodFile) as SignedData
      
      val eContentAsn1InputStream = ASN1InputStream(sodFile.eContent.inputStream())
    //   val eContentDecomposed: ASN1Primitive = eContentAsn1InputStream.readObject()

      val passport = mutableMapOf<String, Any>()
      passport["mrz"] = mrzInfo.toString()
      passport["signatureAlgorithm"] = sodFile.docSigningCertificate.sigAlgName // this one is new
      Log.d("CustomPassportReaderModule", "sodFile.docSigningCertificate: ${sodFile.docSigningCertificate}")

      val certificate = sodFile.docSigningCertificate
      val certificateBytes = certificate.encoded
      val certificateBase64 = Base64.encodeToString(certificateBytes, Base64.DEFAULT)
      Log.d("CustomPassportReaderModule", "certificateBase64: ${certificateBase64}")
      

      passport["documentSigningCertificate"] = certificateBase64

      val publicKey = sodFile.docSigningCertificate.publicKey
      if (publicKey is RSAPublicKey) {
        passport["modulus"] = publicKey.modulus.toString()
      } else if (publicKey is ECPublicKey) {
        // Handle the elliptic curve public key case
        
        // val w = publicKey.getW()
        // passport["publicKeyW"] = w.toString()
        
        // val ecParams = publicKey.getParams()
        // passport.putInt("cofactor", ecParams.getCofactor())
        // passport["curve"] = ecParams.getCurve().toString()
        // passport["generator"] = ecParams.getGenerator().toString()
        // passport["order"] = ecParams.getOrder().toString()
        // if (ecParams is ECNamedCurveSpec) {
        //     passport["curveName"] = ecParams.getName()
        // }

      //   Old one, probably wrong:
      //     passport["curveName"] = (publicKey.parameters as ECNamedCurveSpec).name
      //     passport.putString("curveName", (publicKey.parameters.algorithm)) or maybe this
        passport["publicKeyQ"] = publicKey.q.toString()
      }

      passport["dataGroupHashes"] = gson.toJson(sodFile.dataGroupHashes)
      passport["eContent"] = gson.toJson(sodFile.eContent)
      passport["encryptedDigest"] = gson.toJson(sodFile.encryptedDigest)

      // passport["encapContentInfo"] = gson.toJson(sodFile.encapContentInfo)
      // passport["contentInfo"] = gson.toJson(sodFile.contentInfo)
      passport["digestAlgorithm"] = gson.toJson(sodFile.digestAlgorithm)
      passport["signerInfoDigestAlgorithm"] = gson.toJson(sodFile.signerInfoDigestAlgorithm)
      passport["digestEncryptionAlgorithm"] = gson.toJson(sodFile.digestEncryptionAlgorithm)
      passport["LDSVersion"] = gson.toJson(sodFile.getLDSVersion())
      passport["unicodeVersion"] = gson.toJson(sodFile.unicodeVersion)


      // Get EncapContent (data group hashes) using reflection in Kotlin
      val getENC: Method = SODFile::class.java.getDeclaredMethod("getLDSSecurityObject", SignedData::class.java)
      getENC.isAccessible = true
      val signedDataField: Field = sodFile::class.java.getDeclaredField("signedData")
      signedDataField.isAccessible = true
      val signedData: SignedData = signedDataField.get(sodFile) as SignedData
      val ldsso: LDSSecurityObject = getENC.invoke(sodFile, signedData) as LDSSecurityObject

      passport["encapContent"] = gson.toJson(ldsso.encoded)

      // Convert the document signing certificate to PEM format
      val docSigningCert = sodFile.docSigningCertificate
      val pemCert = "-----BEGIN CERTIFICATE-----\n" + Base64.encodeToString(docSigningCert.encoded, Base64.DEFAULT) + "-----END CERTIFICATE-----"
      passport["documentSigningCertificate"] = pemCert

      // passport["getDocSigningCertificate"] = gson.toJson(sodFile.getDocSigningCertificate)
      // passport["getIssuerX500Principal"] = gson.toJson(sodFile.getIssuerX500Principal)
      // passport["getSerialNumber"] = gson.toJson(sodFile.getSerialNumber)


      // Another way to get signing time is to get into signedData.signerInfos, then search for the ICO identifier 1.2.840.113549.1.9.5 
      // passport["signerInfos"] = gson.toJson(signedData.signerInfos)
      
      //   Log.d("CustomPassportReaderModule", "signedData.digestAlgorithms: ${gson.toJson(signedData.digestAlgorithms)}")
      //   Log.d("CustomPassportReaderModule", "signedData.signerInfos: ${gson.toJson(signedData.signerInfos)}")
      //   Log.d("CustomPassportReaderModule", "signedData.certificates: ${gson.toJson(signedData.certificates)}")
      
      var quality = 100
      val base64 = bitmap?.let { toBase64(it, quality) }
      val photo = mutableMapOf<String, Any>()
      photo["base64"] = base64 ?: ""
      photo["width"] = bitmap?.width?: 0
      photo["height"] = bitmap?.height?: 0
      passport["photo"] = photo
      // passport["dg2File"] = gson.toJson(dg2File)
      dump["openpassport"] = gson.toJson(passport)
      
      eventMessageEmitter(Messages.COMPLETED)
      scanPromise?.resolve(dump)
      eventMessageEmitter(Messages.RESET)
      resetState()
    }
  }
}
