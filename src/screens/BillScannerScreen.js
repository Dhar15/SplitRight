// screens/BillScannerScreen.js
import React, { useState, useEffect, useRef } from 'react';
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  Alert,
  ActivityIndicator,
  Image,
  ScrollView,
  KeyboardAvoidingView,
  Platform,
} from 'react-native';
import { CameraView, CameraType, useCameraPermissions } from 'expo-camera';
import * as ImagePicker from 'expo-image-picker';
import { useNavigation } from 'expo-router';
import { LinearGradient } from 'expo-linear-gradient';
import * as FileSystem from 'expo-file-system';
import Constants from 'expo-constants';

const apiKey = Constants.expoConfig.extra.EXPO_PUBLIC_GOOGLE_API_KEY;

// ---------- Receipt parsing helpers ----------
const toAmount = (token) => {
  const t = token.replace(/^(?:₹|rs\.?|inr)/i, '').replace(/,/g, '');
  return /^-?\d+\.\d{2}$/.test(t) ? parseFloat(t) : null;
};

const extractWords = (fullTextAnnotation) => {
  const words = [];
  (fullTextAnnotation?.pages || []).forEach(page =>
    (page.blocks || []).forEach(block =>
      (block.paragraphs || []).forEach(par =>
        (par.words || []).forEach(w => {
          const text = (w.symbols || []).map(s => s.text).join('');
          // Vision omits x or y when they are 0
          const v = (w.boundingBox?.vertices || []).map(p => ({ x: p.x || 0, y: p.y || 0 }));
          if (text && v.length === 4) words.push({ text, v });
        })
      )
    )
  );
  return words;
};

const buildRows = (words) => {
  if (!words.length) return [];

  // Text direction (circular mean) so sideways/rotated photos still work
  let sx = 0, sy = 0;
  words.forEach(w => {
    const a = Math.atan2(w.v[1].y - w.v[0].y, w.v[1].x - w.v[0].x);
    sx += Math.cos(a);
    sy += Math.sin(a);
  });
  const angle = Math.atan2(sy, sx);
  const cos = Math.cos(-angle), sin = Math.sin(-angle);
  console.log('[OCR] estimated text angle (deg):', (angle * 180 / Math.PI).toFixed(1));

  words.forEach(w => {
    const cx = w.v.reduce((s, p) => s + p.x, 0) / 4;
    const cy = w.v.reduce((s, p) => s + p.y, 0) / 4;
    w.x = cx * cos - cy * sin;
    w.y = cx * sin + cy * cos;
    w.h = Math.hypot(w.v[3].x - w.v[0].x, w.v[3].y - w.v[0].y);
  });

  const heights = words.map(w => w.h).sort((a, b) => a - b);
  const tol = Math.max(4, heights[Math.floor(heights.length / 2)] * 0.6);

  const rows = [];
  [...words].sort((a, b) => a.y - b.y).forEach(w => {
    const row = rows[rows.length - 1];
    if (row && Math.abs(w.y - row.y) <= tol) {
      row.words.push(w);
      row.y = row.words.reduce((s, x) => s + x.y, 0) / row.words.length;
    } else {
      rows.push({ y: w.y, words: [w] });
    }
  });

  return rows.map(r => {
    r.words.sort((a, b) => a.x - b.x);
    const tokens = r.words.map(w => w.text);
    return { tokens, text: tokens.join(' ') };
  });
};

const RX = {
  itemHeader: /\b(item|items|description|particulars)\b/i,
  colHeader: /\b(qty|quantity|rate|price|amt|amount)\b/i,
  subtotal: /sub\s*-?\s*total|total\s*qty|total\s*quantity/i,
  roundOff: /round\s*-?\s*off/i,
  grandTotal: /grand\s*total|net\s*(payable|amount|total)|amount\s*(payable|due)|total\s*payable|bill\s*amount|total\s*amount/i,
  totalTax: /total\s*(tax|gst)/i,
  tax: /\b(cgst|sgst|igst|utgst|gst|vat|cess|tax)\b/i,
  service: /\b(service|srv|svc)\b/i,
  discount: /\b(discount|coupon|promo|saving)/i,
  tip: /\b(tip|gratuity)\b/i,
};

const parseRows = (rows, startState) => {
  const out = {
    items: [], taxParts: 0, totalTax: null, service: 0, discount: 0,
    tips: 0, roundOff: 0, printedSubtotal: null, printedGrand: null,
  };
  let state = startState; // 'header' -> 'items' -> 'summary'
  let pending = '';       // a name line with no amount (wrapped item names)

  rows.forEach(({ tokens, text }) => {
    if (state === 'header') {
      if (RX.itemHeader.test(text) && RX.colHeader.test(text)) {
        state = 'items';
        console.log('[OCR] items section starts at:', text);
      }
      return;
    }

    const lastIdx = tokens.map(t => toAmount(t) !== null).lastIndexOf(true);
    let amount = lastIdx >= 0 ? toAmount(tokens[lastIdx]) : null;
    if (amount !== null && lastIdx > 0 && /^[-−–]$/.test(tokens[lastIdx - 1])) {
      amount = -Math.abs(amount); // "- 0.25" read as two tokens
    }

    if (RX.subtotal.test(text)) {
      if (amount !== null) out.printedSubtotal = amount;
      state = 'summary';
      pending = '';
      console.log('[OCR] subtotal row:', text);
      return;
    }
    if (amount === null) {
      if (state === 'items') pending = text; // maybe first line of a wrapped name
      return;
    }

    if (RX.roundOff.test(text)) { out.roundOff += amount; return; }
    if (RX.grandTotal.test(text)) { out.printedGrand = amount; state = 'summary'; return; }
    if (RX.totalTax.test(text)) { out.totalTax = amount; return; }
    if (RX.tax.test(text)) { out.taxParts += amount; return; }
    if (RX.service.test(text)) { out.service += amount; return; }
    if (RX.discount.test(text)) { out.discount += Math.abs(amount); return; }
    if (RX.tip.test(text)) { out.tips += amount; return; }
    if (/^\s*total\b/i.test(text)) { if (out.printedGrand === null) out.printedGrand = amount; return; }

    if (state !== 'items') return;

    // Item row: [name...] [qty] [rate?] amount
    const rest = tokens.slice(0, lastIdx);
    while (rest.length && toAmount(rest[rest.length - 1]) !== null) rest.pop(); // drop rate column
    let qty = 1;
    if (rest.length && /^\d{1,3}$/.test(rest[rest.length - 1]) && (rest.length > 1 || pending)) {
      qty = parseInt(rest.pop(), 10);
    }
    let name = rest.join(' ').replace(/^\d+[.)]\s*/, '').trim();
    if (pending) name = `${pending} ${name}`.trim();
    pending = '';

    if (!name) { console.log('[OCR] skipped nameless row:', text); return; }
    console.log(`[OCR] item: "${name}" qty=${qty} amount=${amount}`);
    out.items.push({ name: qty > 1 ? `${name} ×${qty}` : name, amount, quantity: qty });
  });

  return out;
};

const parseReceiptFromWords = (fullTextAnnotation) => {
  const rows = buildRows(extractWords(fullTextAnnotation));
  rows.forEach((r, i) => console.log(`[OCR] row ${i}: ${r.text}`));

  let res = parseRows(rows, 'header');
  if (res.items.length === 0) {
    console.log('[OCR] no items header found, retrying without section detection');
    res = parseRows(rows, 'items');
  }

  const r2 = (n) => Math.round(n * 100) / 100;
  const subtotal = r2(res.items.reduce((s, i) => s + i.amount, 0));
  let taxes = res.totalTax ?? res.taxParts;   // printed "Total Tax" beats CGST+SGST rounding
  let discounts = res.discount;
  if (res.roundOff < 0) discounts += -res.roundOff; else taxes += res.roundOff;
  const serviceCharges = res.service + res.tips;
  const grandTotal = r2(subtotal + taxes + serviceCharges - discounts);

  const warnings = [];
  if (res.printedSubtotal !== null && Math.abs(res.printedSubtotal - subtotal) > 0.5) {
    warnings.push(`Items add up to ₹${subtotal.toFixed(2)} but the bill's subtotal is ₹${res.printedSubtotal.toFixed(2)}. Some items may be missing or wrong.`);
  }
  if (res.printedGrand !== null && Math.abs(res.printedGrand - grandTotal) > 0.5) {
    warnings.push(`Calculated total ₹${grandTotal.toFixed(2)} differs from the printed total ₹${res.printedGrand.toFixed(2)}. Please review.`);
  }
  console.log('[OCR] parse summary:', { subtotal, taxes, serviceCharges, discounts, grandTotal, warnings });

  return {
    items: res.items,
    subtotal,
    taxes: r2(taxes),
    serviceCharges: r2(serviceCharges),
    discounts: r2(discounts),
    tips: 0,
    grandTotal,
    meta: { printedSubtotal: res.printedSubtotal, printedGrandTotal: res.printedGrand, warnings },
  };
};

const BillScannerScreen = () => {
  const navigation = useNavigation();
  const [permission, requestPermission] = useCameraPermissions();
  const [facing, setFacing] = useState('back');
  const [isProcessing, setIsProcessing] = useState(false);
  const [capturedImage, setCapturedImage] = useState(null);
  const [showCamera, setShowCamera] = useState(true);
  const cameraRef = useRef(null);

    const performOCR = async (imageUri) => {
    try {
      const base64Image = await FileSystem.readAsStringAsync(imageUri, {
        encoding: FileSystem.EncodingType.Base64,
      });

      const body = {
        requests: [
          {
            image: { content: base64Image },
            features: [{ type: 'TEXT_DETECTION' }],
          },
        ],
      };

      console.log('Base64 Image Length:', base64Image.length);

      const response = await fetch(
        `https://vision.googleapis.com/v1/images:annotate?key=${apiKey}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(body),
        }
      );

      const result = await response.json();
      console.log('Google Vision raw response:', result);

      // Add safety checks
      if (
        !result.responses ||
        !Array.isArray(result.responses) ||
        !result.responses[0] ||
        !result.responses[0].fullTextAnnotation
      ) {
        throw new Error('Google Vision response missing expected fields');
      }

      const response0 = result.responses[0];

      if (!response0) {
        throw new Error('Google Vision returned an empty response');
      }

      const text = response0.fullTextAnnotation?.text || '';
      console.log('OCR Text:', text);

      const parsed = response0.fullTextAnnotation?.pages?.length
        ? parseReceiptFromWords(response0.fullTextAnnotation)
        : parseReceiptText(text);
      return parsed;
    } catch (error) {
      console.error('OCR error:', error);
      throw error;
    }
  };

  const parseReceiptText = (text) => {
  const lines = text.split('\n');

  const items = [];
  let subtotal = 0;
  let taxes = 0;
  let serviceCharges = 0;
  let discounts = 0;

  for (let line of lines) {
    const match = line.match(/(.+?)\s+([\d\.]+)$/);
    if (match) {
      const name = match[1].trim();
      const amount = parseFloat(match[2]);
      if (!isNaN(amount)) {
        if (/tax/i.test(name)) {
          taxes += amount;
        } else if (/service/i.test(name)) {
          serviceCharges += amount;
        } else if (/discount/i.test(name)) {
          discounts += amount;
        } else {
          items.push({ name, amount });
          subtotal += amount;
        }
      }
    }
  }

  return { items, subtotal, taxes, serviceCharges, discounts };
};


  const takePicture = async () => {
    if (cameraRef.current) {
      try {
        setIsProcessing(true);
        const photo = await cameraRef.current.takePictureAsync({
          quality: 0.8,
          base64: false,
        });
        
        setCapturedImage(photo.uri);
        setShowCamera(false);
        
        // Process the image with OCR
        await processImage(photo.uri);
      } catch (error) {
        console.error('Error taking picture:', error);
        Alert.alert('Error', 'Failed to take picture. Please try again.');
        setIsProcessing(false);
      }
    }
  };

  const pickImage = async () => {
    try {
      const result = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ImagePicker.MediaTypeOptions.Images,
        allowsEditing: true,
        aspect: [3, 4],
        quality: 0.8,
      });

      if (!result.canceled) {
        setIsProcessing(true);
        setCapturedImage(result.assets[0].uri);
        setShowCamera(false);
        
        // Process the image with OCR
        await processImage(result.assets[0].uri);
      }
    } catch (error) {
      console.error('Error picking image:', error);
      Alert.alert('Error', 'Failed to pick image. Please try again.');
    }
  };

  const processImage = async (imageUri) => {
    try {
      // Perform OCR on the image
      const ocrResults = await performOCR(imageUri);

      console.log('BillScannerScreen: OCR Results:', ocrResults);
      console.log('BillScannerScreen: Scanned Image URI:', imageUri);
      
      // Navigate to BillInputScreen with OCR results
      navigation.navigate('BillInput', {
        ocrResults: ocrResults,
        scannedImage: imageUri,
      });
    } catch (error) {
      console.error('OCR processing error:', error);
      Alert.alert(
        'Processing Error', 
        'Failed to process the bill. Would you like to try again or enter details manually?',
        [
          { text: 'Try Again', onPress: () => retryScanning() },
          { text: 'Manual Entry', onPress: () => navigation.navigate('BillInput') }
        ]
      );
    } finally {
      setIsProcessing(false);
    }
  };

  const retryScanning = () => {
    setCapturedImage(null);
    setShowCamera(true);
    setIsProcessing(false);
  };

  const toggleCameraFacing = () => {
    setFacing(current => (current === 'back' ? 'front' : 'back'));
  };

  if (!permission) {
    // Camera permissions are still loading
    return (
      <View style={styles.container}>
        <Text>Requesting camera permission...</Text>
      </View>
    );
  }

  if (!permission.granted) {
    // Camera permissions are not granted yet
    return (
      <View style={styles.container}>
        <Text style={styles.permissionText}>
          Camera permission is required to scan bills
        </Text>
        <TouchableOpacity 
          style={styles.permissionButton}
          onPress={requestPermission}
        >
          <Text style={styles.permissionButtonText}>Grant Permission</Text>
        </TouchableOpacity>
      </View>
    );
  }

  return (
    <KeyboardAvoidingView 
      style={styles.container} 
      behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
    >
      {/* Header */}
      <View style={styles.header}>
        <TouchableOpacity onPress={() => navigation.goBack()}>
          <Text style={styles.backButton}>← Back</Text>
        </TouchableOpacity>
        <Text style={styles.title}>Scan Bill</Text>
        <View style={styles.headerSpacer} />
      </View>

      {/* Processing Overlay */}
      {isProcessing && (
        <View style={styles.processingOverlay}>
          <LinearGradient
            colors={['rgba(0,0,0,0.8)', 'rgba(0,0,0,0.9)']}
            style={styles.processingGradient}
          >
            <ActivityIndicator size="large" color="#4CAF50" />
            <Text style={styles.processingText}>Processing your bill...</Text>
            <Text style={styles.processingSubtext}>
              Our AI is reading the receipt and extracting items
            </Text>
          </LinearGradient>
        </View>
      )}

      {showCamera ? (
        <>
          {/* Camera View */}
          <View style={styles.cameraContainer}>
            <CameraView
              ref={cameraRef}
              style={styles.camera}
              facing={facing}
            >
              {/* Camera Overlay */}
              <View style={styles.cameraOverlay}>
                <View style={styles.scanFrame}>
                  <View style={[styles.corner, styles.topLeft]} />
                  <View style={[styles.corner, styles.topRight]} />
                  <View style={[styles.corner, styles.bottomLeft]} />
                  <View style={[styles.corner, styles.bottomRight]} />
                </View>
                
                <Text style={styles.instructionText}>
                  Position the bill within the frame
                </Text>
              </View>
            </CameraView>
          </View>

          {/* Camera Controls */}
          <View style={styles.controlsContainer}>
            <TouchableOpacity style={styles.galleryButton} onPress={pickImage}>
              <Text style={styles.controlIcon}>🖼️</Text>
            </TouchableOpacity>

            <TouchableOpacity style={styles.captureButton} onPress={takePicture}>
              <View style={styles.captureButtonInner} />
            </TouchableOpacity>

            <View style={styles.cameraOptions}>
              <TouchableOpacity style={styles.optionButton} onPress={toggleCameraFacing}>
                <Text style={styles.controlIcon}>🔄</Text>
              </TouchableOpacity>
            </View>
          </View>
        </>
      ) : (
        <>
          {/* Preview Image */}
          <ScrollView style={styles.previewContainer}>
            <View style={styles.imagePreview}>
              <Image source={{ uri: capturedImage }} style={styles.previewImage} />
              
              <View style={styles.previewActions}>
                <TouchableOpacity 
                  style={styles.retakeButton} 
                  onPress={retryScanning}
                >
                  <Text style={styles.retakeButtonText}>Retake Photo</Text>
                </TouchableOpacity>
                
                <TouchableOpacity 
                  style={styles.manualButton} 
                  onPress={() => navigation.navigate('BillInput')}
                >
                  <Text style={styles.manualButtonText}>Enter Manually</Text>
                </TouchableOpacity>
              </View>
            </View>
          </ScrollView>
        </>
      )}

      {/* Tips Section */}
      <View style={styles.tipsContainer}>
        <Text style={styles.tipsTitle}>📋 Scanning Tips</Text>
        <View style={styles.tipsList}>
          <Text style={styles.tipItem}>• Ensure good lighting</Text>
          <Text style={styles.tipItem}>• Keep the bill flat and straight</Text>
          <Text style={styles.tipItem}>• Avoid shadows and reflections</Text>
        </View>
      </View>
    </KeyboardAvoidingView>
  );
};

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#000',
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    padding: 20,
    paddingTop: 60,
    backgroundColor: 'rgba(0,0,0,0.8)',
    zIndex: 10,
  },
  backButton: {
    fontSize: 16,
    color: '#4CAF50',
    fontWeight: '600',
  },
  title: {
    fontSize: 20,
    fontWeight: 'bold',
    color: '#fff',
  },
  headerSpacer: {
    width: 50,
  },
  cameraContainer: {
    flex: 1,
  },
  camera: {
    flex: 1,
  },
  cameraOverlay: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    backgroundColor: 'rgba(0,0,0,0.3)',
  },
  scanFrame: {
    width: 280,
    height: 400,
    position: 'relative',
    marginBottom: 40,
  },
  corner: {
    position: 'absolute',
    width: 20,
    height: 20,
    borderColor: '#4CAF50',
    borderWidth: 3,
  },
  topLeft: {
    top: 0,
    left: 0,
    borderRightWidth: 0,
    borderBottomWidth: 0,
  },
  topRight: {
    top: 0,
    right: 0,
    borderLeftWidth: 0,
    borderBottomWidth: 0,
  },
  bottomLeft: {
    bottom: 0,
    left: 0,
    borderRightWidth: 0,
    borderTopWidth: 0,
  },
  bottomRight: {
    bottom: 0,
    right: 0,
    borderLeftWidth: 0,
    borderTopWidth: 0,
  },
  instructionText: {
    color: '#fff',
    fontSize: 16,
    textAlign: 'center',
    backgroundColor: 'rgba(0,0,0,0.7)',
    paddingHorizontal: 20,
    paddingVertical: 10,
    borderRadius: 20,
  },
  controlsContainer: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 30,
    paddingVertical: 30,
    backgroundColor: 'rgba(0,0,0,0.8)',
  },
  galleryButton: {
    alignItems: 'center',
    flex: 1,
  },
  controlIcon: {
    fontSize: 24,
    marginBottom: 5,
  },
  captureButton: {
    width: 80,
    height: 80,
    borderRadius: 40,
    backgroundColor: '#fff',
    justifyContent: 'center',
    alignItems: 'center',
    marginHorizontal: 30,
  },
  captureButtonInner: {
    width: 70,
    height: 70,
    borderRadius: 35,
    backgroundColor: '#4CAF50',
  },
  cameraOptions: {
    flex: 1,
    alignItems: 'center',
  },
  optionButton: {
    alignItems: 'center',
    marginVertical: 5,
  },
  previewContainer: {
    flex: 1,
    backgroundColor: '#f8f9fa',
  },
  imagePreview: {
    padding: 20,
    alignItems: 'center',
  },
  previewImage: {
    width: '100%',
    height: 400,
    borderRadius: 12,
    marginBottom: 20,
  },
  previewActions: {
    flexDirection: 'row',
    justifyContent: 'space-around',
    width: '100%',
  },
  retakeButton: {
    backgroundColor: '#f0f0f0',
    paddingHorizontal: 20,
    paddingVertical: 12,
    borderRadius: 8,
    flex: 1,
    marginRight: 10,
    alignItems: 'center',
  },
  retakeButtonText: {
    color: '#333',
    fontWeight: '600',
  },
  manualButton: {
    backgroundColor: '#4CAF50',
    paddingHorizontal: 20,
    paddingVertical: 12,
    borderRadius: 8,
    flex: 1,
    marginLeft: 10,
    alignItems: 'center',
  },
  manualButtonText: {
    color: '#fff',
    fontWeight: '600',
  },
  tipsContainer: {
    backgroundColor: 'rgba(0,0,0,0.8)',
    padding: 20,
  },
  tipsTitle: {
    color: '#fff',
    fontSize: 16,
    fontWeight: 'bold',
    marginBottom: 10,
  },
  tipsList: {
    marginLeft: 10,
  },
  tipItem: {
    color: '#ccc',
    fontSize: 14,
    marginBottom: 4,
  },
  processingOverlay: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    zIndex: 1000,
  },
  processingGradient: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
  },
  processingText: {
    color: '#fff',
    fontSize: 20,
    fontWeight: 'bold',
    marginTop: 20,
    textAlign: 'center',
  },
  processingSubtext: {
    color: '#ccc',
    fontSize: 16,
    marginTop: 10,
    textAlign: 'center',
    paddingHorizontal: 40,
  },
  permissionText: {
    color: '#333',
    fontSize: 18,
    textAlign: 'center',
    marginBottom: 20,
  },
  permissionButton: {
    backgroundColor: '#4CAF50',
    paddingHorizontal: 30,
    paddingVertical: 15,
    borderRadius: 25,
    alignItems: 'center',
  },
  permissionButtonText: {
    color: '#fff',
    fontSize: 16,
    fontWeight: 'bold',
  },
});

export default BillScannerScreen;