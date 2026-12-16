import { StatusBar } from 'expo-status-bar';
import * as ImagePicker from 'expo-image-picker';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as MediaLibrary from 'expo-media-library/legacy';
import * as Notifications from 'expo-notifications';
import { AndroidImportance } from 'expo-notifications';
import * as SecureStore from 'expo-secure-store';
import * as Sharing from 'expo-sharing';
import { useEffect, useMemo, useRef, useState, type ComponentRef } from 'react';
import {
  ActivityIndicator,
  Alert,
  Image,
  Linking,
  Modal,
  Pressable,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';

type PaymentRecord = {
  id: string;
  type: 'charge' | 'payment';
  amount: number;
  note: string;
  createdAt: string;
  balanceAfter: number;
};

type ReminderChannel = 'whatsapp' | 'sms' | 'manual';
type ReminderLanguage = 'en' | 'hi';

type Customer = {
  id: string;
  name: string;
  phone: string;
  balance: number;
  note: string;
  initials: string;
  color: string;
  dueDate?: string;
  reminderChannel?: ReminderChannel;
  reminderLanguage?: ReminderLanguage;
  reminderMessage?: string;
  whatsappOptIn?: boolean;
  reminderStatus?: 'scheduled' | 'sending' | 'accepted' | 'failed';
  notificationId?: string;
  history?: PaymentRecord[];
};

type BrowserPhoto = { uri: string; fileName?: string | null; mimeType?: string | null };
type AuthUser = { id: string; displayName?: string; email?: string; phone?: string };
type ThemeMode = 'light' | 'dark';
const apiUrl = (
 process.env.EXPO_PUBLIC_API_URL ?? 'https://paisareminder-api.onrender.com'
).replace(/\/$/, '');
const authTokenKey = '@hisabkitab/auth-token';
const themeStorageKey = '@hisabkitab/theme';
const profileAvatarStoragePrefix = '@hisabkitab/profile-avatar:';

const readApiJson = async <T,>(response: Response, invalidResponseMessage: string): Promise<T> => {
  try {
    return (await response.json()) as T;
  } catch {
    throw new Error(invalidResponseMessage);
  }
};

const browserPhotoName = (photo: BrowserPhoto, purpose: 'receipt' | 'photo') => {
  if (photo.fileName) return photo.fileName;
  const extension = photo.mimeType?.split('/')[1]?.replace('jpeg', 'jpg').replace(/[^\w]/g, '') || 'jpg';
  return `hisabkitab-${purpose}-${Date.now()}.${extension}`;
};

const saveBrowserPhoto = (photo: BrowserPhoto, purpose: 'receipt' | 'photo') => {
  if (typeof document === 'undefined') throw new Error('Photo downloads are unavailable in this browser.');
  const downloadLink = document.createElement('a');
  downloadLink.href = photo.uri;
  downloadLink.download = browserPhotoName(photo, purpose);
  downloadLink.style.display = 'none';
  document.body.appendChild(downloadLink);
  downloadLink.click();
  downloadLink.remove();
};

const shareBrowserPhoto = async (photo: BrowserPhoto) => {
  if (typeof navigator === 'undefined' || typeof File === 'undefined') return false;
  const browserShare = navigator as Navigator & {
    canShare?: (data: { files: File[]; title: string }) => boolean;
    share?: (data: { files: File[]; title: string }) => Promise<void>;
  };
  if (!browserShare.canShare || !browserShare.share) return false;

  const response = await fetch(photo.uri);
  if (!response.ok) throw new Error('The captured photo could not be opened for sharing.');
  const blob = await response.blob();
  const file = new File([blob], browserPhotoName(photo, 'photo'), {
    type: photo.mimeType ?? blob.type ?? 'image/jpeg',
  });
  const shareData = { files: [file], title: 'PaisaReminder photo' };
  if (!browserShare.canShare(shareData)) return false;
  await browserShare.share(shareData);
  return true;
};

const getStoredToken = () =>
  Platform.OS === 'web'
    ? AsyncStorage.getItem(authTokenKey)
    : SecureStore.getItemAsync(authTokenKey);

const storeToken = (token: string) =>
  Platform.OS === 'web'
    ? AsyncStorage.setItem(authTokenKey, token)
    : SecureStore.setItemAsync(authTokenKey, token);

const removeStoredToken = () =>
  Platform.OS === 'web'
    ? AsyncStorage.removeItem(authTokenKey)
    : SecureStore.deleteItemAsync(authTokenKey);

function normalizePhoneNumber(phone: string) {
  const trimmed = phone.trim();
  const digits = trimmed.replace(/\D/g, '');
  if (trimmed.startsWith('+') && digits.length >= 8 && digits.length <= 15) {
    return `+${digits}`;
  }
  if (digits.length === 10) return `+91${digits}`;
  if (digits.length === 11 && digits.startsWith('0')) return `+91${digits.slice(1)}`;
  if (digits.length === 12 && digits.startsWith('91')) return `+${digits}`;
  return null;
}

const money = (amount: number) =>
  `₹${Math.round(amount).toLocaleString('en-IN')}`;

const defaultReminderMessage = (language: ReminderLanguage) =>
  language === 'hi'
    ? 'नमस्ते {name}, आपको {amount} का भुगतान {dueDate} तक करना है। कृपया सुविधा अनुसार भुगतान करें।'
    : 'Hi {name}, your payment of {amount} is due on {dueDate}. Please pay at your convenience.';

const formatReminderDate = (date: string) => {
  const parsed = new Date(`${date}T00:00:00`);
  return Number.isNaN(parsed.getTime())
    ? date
    : parsed.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
};

const parseDueDate = (value: string) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(year, month - 1, day, 9);
  return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day
    ? date
    : null;
};

async function scheduleOwnerNotification(customer: Customer) {
  if (Platform.OS === 'web' || !customer.dueDate || customer.balance <= 0) return undefined;
  const dueAt = parseDueDate(customer.dueDate);
  if (!dueAt || dueAt.getTime() <= Date.now()) return undefined;
  if (Platform.OS === 'android') {
    await Notifications.setNotificationChannelAsync('payment-reminders', {
      name: 'Payment reminders',
      importance: AndroidImportance.DEFAULT,
    });
  }
  const permission = await Notifications.getPermissionsAsync();
  const finalPermission = permission.granted
    ? permission
    : await Notifications.requestPermissionsAsync();
  if (!finalPermission.granted) {
    Alert.alert(
      'Device notifications are off',
      'The server can still send the customer reminder, but this device will not notify you. Enable notifications in device settings.',
    );
    return undefined;
  }
  return Notifications.scheduleNotificationAsync({
    content: {
      title: 'Payment reminder',
      body: `${customer.name} owes ${money(customer.balance)}${customer.reminderChannel === 'manual' ? '' : ` · ${customer.reminderChannel} message scheduled`}`,
      data: { customerId: customer.id },
    },
    trigger: {
      type: Notifications.SchedulableTriggerInputTypes.DATE,
      date: dueAt,
    },
  });
}

const renderReminderMessage = (customer: Customer) => {
  const language = customer.reminderLanguage ?? 'en';
  const template = customer.reminderMessage?.trim() || defaultReminderMessage(language);
  return template
    .replaceAll('{name}', customer.name)
    .replaceAll('{amount}', money(customer.balance))
    .replaceAll('{dueDate}', customer.dueDate ? formatReminderDate(customer.dueDate) : 'soon');
};

async function openContactAction(phone: string, action: 'call' | 'message', message?: string) {
  const url = action === 'call'
    ? `tel:${phone}`
    : `sms:${phone}${message ? `?body=${encodeURIComponent(message)}` : ''}`;
  try {
    const supported = await Linking.canOpenURL(url);
    if (!supported) {
      Alert.alert('Action unavailable', `This device cannot ${action} from the app.`);
      return;
    }
    await Linking.openURL(url);
  } catch {
    Alert.alert('Could not open app', `Please try ${action === 'call' ? 'calling' : 'messaging'} again.`);
  }
}

async function openWhatsAppChat(phone: string, message?: string) {
  const normalizedPhone = normalizePhoneNumber(phone);
  if (!normalizedPhone) {
    Alert.alert('Invalid phone number', 'Add a valid phone number with country code for WhatsApp.');
    return;
  }
  try {
    const text = message ? `?text=${encodeURIComponent(message)}` : '';
    await Linking.openURL(`https://wa.me/${normalizedPhone.slice(1)}${text}`);
  } catch {
    Alert.alert('Could not open WhatsApp', 'Please try opening the customer chat again.');
  }
}

const actionTileStyles = StyleSheet.create({
  actionTile: { alignItems: 'center', width: '23%' },
  actionIcon: { width: 51, height: 51, borderRadius: 17, alignItems: 'center', justifyContent: 'center' },
  actionEmoji: { fontSize: 21, color: '#176B50', fontWeight: '700' },
  actionLabel: { fontSize: 10, fontWeight: '600', marginTop: 7, textAlign: 'center' },
});

function ActionTile({
  icon,
  label,
  color,
  onPress,
  darkMode,
}: {
  icon: string;
  label: string;
  color: string;
  onPress: () => void;
  darkMode: boolean;
}) {
  return (
    <Pressable accessibilityRole="button" onPress={onPress} style={actionTileStyles.actionTile}>
      <View style={[actionTileStyles.actionIcon, { backgroundColor: color }]}>
        <Text style={actionTileStyles.actionEmoji}>{icon}</Text>
      </View>
      <Text style={[actionTileStyles.actionLabel, { color: darkMode ? '#D5DED7' : '#43564B' }]}>{label}</Text>
    </Pressable>
  );
}

function AppContent() {
  const [themeMode, setThemeMode] = useState<ThemeMode>('light');
  const [themeReady, setThemeReady] = useState(false);
  const styles = useMemo(() => createStyles(themeMode), [themeMode]);
  const [authUser, setAuthUser] = useState<AuthUser | null>(null);
  const [authToken, setAuthToken] = useState<string | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const [profileReady, setProfileReady] = useState(false);
  const [profileAvatar, setProfileAvatar] = useState<string | null>(null);
  const [profileModalOpen, setProfileModalOpen] = useState(false);
  const [profileDraftName, setProfileDraftName] = useState('');
  const [profileDraftAvatar, setProfileDraftAvatar] = useState<string | null>(null);
  const [profileSaving, setProfileSaving] = useState(false);
  const [authMode, setAuthMode] = useState<'login' | 'register'>('login');
  const [emailAuthMode, setEmailAuthMode] = useState<'otp' | 'password'>(
    Platform.OS === 'web' ? 'otp' : 'password',
  );
  const [emailOtpRequested, setEmailOtpRequested] = useState(false);
  const [authEmail, setAuthEmail] = useState('');
  const [emailOtpCode, setEmailOtpCode] = useState('');
  const [authPassword, setAuthPassword] = useState('');
  const [authError, setAuthError] = useState('');
  const [authBusy, setAuthBusy] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const dashboardScrollRef = useRef<ComponentRef<typeof ScrollView> | null>(null);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [storageReady, setStorageReady] = useState(false);
  const [loadedUserId, setLoadedUserId] = useState<string | null>(null);
  const [customerListOffset, setCustomerListOffset] = useState(0);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<'All' | 'They owe' | 'Settled'>('All');
  const [selectedCustomer, setSelectedCustomer] = useState<Customer | null>(null);
  const [entryCustomer, setEntryCustomer] = useState<Customer | null>(null);
  const [quickEntryOpen, setQuickEntryOpen] = useState(false);
  const [customerModalOpen, setCustomerModalOpen] = useState(false);
  const [customerName, setCustomerName] = useState('');
  const [customerPhone, setCustomerPhone] = useState('');
  const [customerAmount, setCustomerAmount] = useState('');
  const [customerDueDate, setCustomerDueDate] = useState('');
  const [customerReminderChannel, setCustomerReminderChannel] = useState<ReminderChannel>('whatsapp');
  const [customerReminderLanguage, setCustomerReminderLanguage] = useState<ReminderLanguage>('en');
  const [customerReminderMessage, setCustomerReminderMessage] = useState(defaultReminderMessage('en'));
  const [aiDraftLoading, setAiDraftLoading] = useState(false);
  const [customerWhatsAppOptIn, setCustomerWhatsAppOptIn] = useState(false);
  const [editingCustomerId, setEditingCustomerId] = useState<string | null>(null);
  const [customerSaving, setCustomerSaving] = useState(false);
  const [entryModalOpen, setEntryModalOpen] = useState(false);
  const [entryMode, setEntryMode] = useState<'charge' | 'payment'>('charge');
  const [entryAmount, setEntryAmount] = useState('');
  const [entryNote, setEntryNote] = useState('');
  const [entrySaving, setEntrySaving] = useState(false);
  const [receiptCount, setReceiptCount] = useState(0);
  const authUserId = authUser?.id;
  const authUserLabel = authUser?.displayName || authUser?.phone || authUser?.email || 'My account';
  const darkMode = themeMode === 'dark';
  const selectedCustomerId = selectedCustomer?.id;

  useEffect(() => {
    if (!authToken || !selectedCustomerId) return;
    let active = true;
    const refreshReminderStatus = async () => {
      try {
        const response = await fetch(`${apiUrl}/api/reminders`, {
          headers: { Authorization: `Bearer ${authToken}` },
        });
        const data = await readApiJson<{
          reminders?: { customerId: string; status: Customer['reminderStatus'] }[];
          error?: string;
        }>(response, 'The reminder service returned an invalid response.');
        if (!response.ok || !Array.isArray(data.reminders)) {
          throw new Error(data.error ?? 'Could not refresh reminder status.');
        }
        if (!active) return;
        const accountStatuses = new Map(data.reminders.map((item) => [item.customerId, item.status]));
        setCustomers((current) => current.map((customer) => {
          const serverStatus = accountStatuses.get(customer.id);
          if (serverStatus) return { ...customer, reminderStatus: serverStatus };
          return customer.reminderStatus === 'scheduled' || customer.reminderStatus === 'sending'
            ? { ...customer, reminderStatus: undefined }
            : customer;
        }));
        setSelectedCustomer((current) => {
          if (!current) return current;
          const serverStatus = accountStatuses.get(current.id);
          return serverStatus
            ? { ...current, reminderStatus: serverStatus }
            : current.reminderStatus === 'scheduled' || current.reminderStatus === 'sending'
              ? { ...current, reminderStatus: undefined }
              : current;
        });
      } catch (error) {
        if (active) {
          Alert.alert(
            'Could not refresh reminder status',
            error instanceof Error ? error.message : 'The reminder service could not be reached.',
          );
        }
      }
    };
    void refreshReminderStatus();
    return () => {
      active = false;
    };
  }, [authToken, selectedCustomerId]);

  useEffect(() => {
    let active = true;
    const loadTheme = async () => {
      try {
        const savedTheme = await AsyncStorage.getItem(themeStorageKey);
        if (active && (savedTheme === 'light' || savedTheme === 'dark')) {
          setThemeMode(savedTheme);
        }
      } catch {
        if (active) Alert.alert('Could not load theme', 'The saved appearance setting could not be restored.');
      } finally {
        if (active) setThemeReady(true);
      }
    };
    void loadTheme();
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (!themeReady) return;
    void AsyncStorage.setItem(themeStorageKey, themeMode).catch(() => {
      Alert.alert('Could not save theme', 'The appearance setting could not be saved on this device.');
    });
  }, [themeMode, themeReady]);

  useEffect(() => {
    let active = true;
    const loadProfileAvatar = async () => {
      setProfileReady(false);
      if (!authUserId) {
        setProfileAvatar(null);
        setProfileReady(true);
        return;
      }

      try {
        const savedAvatar = await AsyncStorage.getItem(`${profileAvatarStoragePrefix}${authUserId}`);
        if (active) setProfileAvatar(savedAvatar);
      } catch (error) {
        if (active) {
          Alert.alert(
            'Could not load profile photo',
            error instanceof Error ? error.message : 'The saved photo could not be opened.',
          );
        }
      } finally {
        if (active) setProfileReady(true);
      }
    };
    void loadProfileAvatar();
    return () => {
      active = false;
    };
  }, [authUserId]);

  useEffect(() => {
    let active = true;
    const restoreAuthentication = async () => {
      try {
        const token = await getStoredToken();
        if (!active) return;
        let sessionExpired = false;
        if (token) {
          const response = await fetch(`${apiUrl}/api/auth/me`, {
            headers: { Authorization: `Bearer ${token}` },
          });
          if (response.status === 401) {
            await removeStoredToken();
            sessionExpired = true;
          } else {
            const data: { user?: AuthUser; error?: string } = await response.json();
            if (!response.ok || !data.user?.id || (!data.user.email && !data.user.phone)) {
              throw new Error(data.error ?? 'Could not verify your session.');
            }
            if (!active) return;
            setAuthToken(token);
            setAuthUser(data.user);
            return;
          }
        }

        if (sessionExpired && active) {
          setAuthError('Your session expired. Please sign in again.');
        }
      } catch {
        if (active) setAuthError('Could not connect to the PaisaReminder server. Start the server and try again.');
      } finally {
        if (active) setAuthReady(true);
      }
    };
    void restoreAuthentication();
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (!authUserId) return;
    let active = true;
    const loadData = async () => {
      try {
        const [savedCustomers, savedReceiptCount] = await Promise.all([
          AsyncStorage.getItem(`@hisabkitab/${authUserId}/customers`),
          AsyncStorage.getItem(`@hisabkitab/${authUserId}/receipt-count`),
        ]);
        if (!active) return;
        if (savedCustomers) {
          const parsed = JSON.parse(savedCustomers) as Customer[];
          if (Array.isArray(parsed)) {
            setCustomers(parsed.map((customer) => ({
              ...customer,
              history: Array.isArray(customer.history) ? customer.history : [],
              reminderChannel:
                customer.reminderChannel === 'whatsapp' ||
                customer.reminderChannel === 'sms' ||
                customer.reminderChannel === 'manual'
                  ? customer.reminderChannel
                  : 'manual',
              reminderLanguage: customer.reminderLanguage === 'hi' ? 'hi' : 'en',
            })));
          }
        } else {
          setCustomers([]);
        }
        const parsedCount = Number(savedReceiptCount ?? 0);
        setReceiptCount(Number.isInteger(parsedCount) && parsedCount >= 0 ? parsedCount : 0);
      } catch {
        if (active) Alert.alert('Could not load saved data', 'Your stored khata could not be restored.');
      } finally {
        if (active) {
          setLoadedUserId(authUserId);
          setStorageReady(true);
        }
      }
    };
    void loadData();
    return () => {
      active = false;
    };
  }, [authUserId]);

  useEffect(() => {
    if (!authUser || !storageReady || loadedUserId !== authUser.id) return;
    void AsyncStorage.setItem(`@hisabkitab/${authUser.id}/customers`, JSON.stringify(customers)).catch(() => {
      Alert.alert('Could not save data', 'The latest khata update could not be saved.');
    });
  }, [authUser, customers, loadedUserId, storageReady]);

  useEffect(() => {
    if (!authUser || !storageReady || loadedUserId !== authUser.id) return;
    void AsyncStorage.setItem(`@hisabkitab/${authUser.id}/receipt-count`, String(receiptCount)).catch(() => {
      Alert.alert('Could not save data', 'The receipt count could not be saved.');
    });
  }, [authUser, loadedUserId, receiptCount, storageReady]);

  const submitAuthentication = async () => {
    const email = authEmail.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      setAuthError('Enter a valid email address.');
      return;
    }
    if (
      authMode === 'register' &&
      (authPassword.length < 10 || authPassword.length > 128)
    ) {
      setAuthError('Choose a password between 10 and 128 characters.');
      return;
    }
    if (authMode === 'login' && !authPassword) {
      setAuthError('Enter your password to sign in.');
      return;
    }

    setAuthBusy(true);
    setAuthError('');
    try {
      const response = await fetch(`${apiUrl}/api/auth/${authMode}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password: authPassword }),
      });
      const data: { token?: string; user?: AuthUser; error?: string } = await response.json();
      if (!response.ok || !data.token || !data.user) {
        throw new Error(data.error ?? 'Authentication failed. Please try again.');
      }
      await storeToken(data.token);
      setAuthToken(data.token);
      setAuthUser(data.user);
      setAuthPassword('');
    } catch (error) {
      setAuthError(
        error instanceof Error
          ? error.message
          : 'Could not reach the server. Check your connection and try again.',
      );
    } finally {
      setAuthBusy(false);
    }
  };

  const requestEmailCode = async () => {
    const email = authEmail.trim().toLowerCase();
    if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      setAuthError('Enter a valid email address.');
      return;
    }

    setAuthBusy(true);
    setAuthError('');
    try {
      const response = await fetch(`${apiUrl}/api/auth/email-otp/request`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email }),
      });
      const data = await readApiJson<{ message?: string; error?: string }>(
        response,
        'Email OTP is not available on the server yet. Restart the API server and try again.',
      );
      if (!response.ok) throw new Error(data.error ?? 'Could not send an email code.');
      setAuthEmail(email);
      setEmailOtpCode('');
      setEmailOtpRequested(true);
    } catch (error) {
      setAuthError(
        error instanceof Error ? error.message : 'Could not reach the server. Check your connection and try again.',
      );
    } finally {
      setAuthBusy(false);
    }
  };

  const verifyEmailCode = async () => {
    const email = authEmail.trim().toLowerCase();
    const code = emailOtpCode.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      setAuthError('Enter a valid email address.');
      return;
    }
    if (!/^\d{6}$/.test(code)) {
      setAuthError('Enter the 6-digit OTP sent to your email.');
      return;
    }

    setAuthBusy(true);
    setAuthError('');
    try {
      const response = await fetch(`${apiUrl}/api/auth/email-otp/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, code }),
      });
      const data = await readApiJson<{ token?: string; user?: AuthUser; error?: string }>(
        response,
        'Email OTP is not available on the server yet. Restart the API server and try again.',
      );
      if (!response.ok || !data.token || !data.user?.id || !data.user.email) {
        throw new Error(data.error ?? 'Could not verify the email code.');
      }
      await storeToken(data.token);
      setAuthToken(data.token);
      setAuthUser(data.user);
      setEmailOtpCode('');
      setEmailOtpRequested(false);
    } catch (error) {
      setAuthError(
        error instanceof Error ? error.message : 'Could not reach the server. Check your connection and try again.',
      );
    } finally {
      setAuthBusy(false);
    }
  };

  const useEmailPassword = () => {
    setEmailAuthMode('password');
    setAuthMode('login');
    setEmailOtpRequested(false);
    setEmailOtpCode('');
    setAuthError('');
  };

  const useEmailOtp = () => {
    setEmailAuthMode('otp');
    setEmailOtpRequested(false);
    setEmailOtpCode('');
    setAuthPassword('');
    setAuthError('');
  };

  const signOut = async () => {
    let logoutError = '';
    if (authToken) {
      try {
        const response = await fetch(`${apiUrl}/api/auth/logout`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${authToken}` },
        });
        if (!response.ok) logoutError = 'The server session could not be revoked.';
      } catch {
        logoutError = 'The server could not be reached to revoke the session.';
      }
    }
    try {
      await removeStoredToken();
    } catch {
      logoutError = 'The sign-in token could not be removed from this device.';
    }
    setAuthToken(null);
    setAuthUser(null);
    setCustomers([]);
    setReceiptCount(0);
    setLoadedUserId(null);
    setStorageReady(false);
    setSelectedCustomer(null);
    if (logoutError) Alert.alert('Signed out on this device', logoutError);
  };

  const toggleTheme = () => {
    setThemeMode((current) => (current === 'light' ? 'dark' : 'light'));
  };

  const openProfileEditor = () => {
    setProfileDraftName(authUser?.displayName ?? '');
    setProfileDraftAvatar(profileAvatar);
    setProfileModalOpen(true);
  };

  const chooseProfilePhoto = async () => {
    try {
      const result = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ['images'],
        allowsEditing: true,
        aspect: [1, 1],
        quality: 0.6,
        base64: true,
      });
      if (result.canceled) return;

      const asset = result.assets[0];
      if (!asset?.base64) {
        Alert.alert('Photo unavailable', 'Choose another photo and try again.');
        return;
      }
      if (asset.base64.length > 750_000) {
        Alert.alert('Photo is too large', 'Choose a smaller photo for your profile picture.');
        return;
      }

      setProfileDraftAvatar(`data:${asset.mimeType ?? 'image/jpeg'};base64,${asset.base64}`);
    } catch (error) {
      Alert.alert(
        'Could not choose photo',
        error instanceof Error ? error.message : 'Please choose a photo and try again.',
      );
    }
  };

  const saveProfile = async () => {
    const displayName = profileDraftName.trim();
    if (!displayName || displayName.length > 80) {
      Alert.alert('Check profile name', 'Enter a name between 1 and 80 characters.');
      return;
    }
    if (!authToken || !authUserId) {
      Alert.alert('Sign in required', 'Please sign in again before updating your profile.');
      return;
    }

    setProfileSaving(true);
    try {
      const response = await fetch(`${apiUrl}/api/auth/profile`, {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${authToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ displayName }),
      });
      const data: { user?: AuthUser; error?: string } = await response.json();
      const updatedUser = data.user;
      if (!response.ok || !updatedUser || updatedUser.id !== authUserId) {
        throw new Error(data.error ?? 'Could not update your profile.');
      }

      setAuthUser(updatedUser);
      let avatarSaveError = '';
      try {
        const avatarKey = `${profileAvatarStoragePrefix}${authUserId}`;
        if (profileDraftAvatar) await AsyncStorage.setItem(avatarKey, profileDraftAvatar);
        else await AsyncStorage.removeItem(avatarKey);
        setProfileAvatar(profileDraftAvatar);
      } catch (error) {
        avatarSaveError =
          error instanceof Error ? error.message : 'The profile photo could not be saved.';
      }

      setProfileModalOpen(false);
      if (avatarSaveError) {
        Alert.alert('Name updated, photo not saved', avatarSaveError);
      }
    } catch (error) {
      Alert.alert(
        'Could not update profile',
        error instanceof Error ? error.message : 'Please try again.',
      );
    } finally {
      setProfileSaving(false);
    }
  };

  const totalDue = customers.reduce((sum, customer) => sum + customer.balance, 0);
  const dueCount = customers.filter((customer) => customer.balance > 0).length;
  const visibleCustomers = useMemo(() => {
    const normalizedQuery = query.trim().toLowerCase();
    return customers.filter((customer) => {
      const matchesQuery =
        customer.name.toLowerCase().includes(normalizedQuery) ||
        customer.phone.includes(normalizedQuery);
      const matchesFilter =
        filter === 'All' ||
        (filter === 'They owe' && customer.balance > 0) ||
        (filter === 'Settled' && customer.balance === 0);
      return matchesQuery && matchesFilter;
    });
  }, [customers, filter, query]);

  const captureAndSavePhoto = async (purpose: 'receipt' | 'photo') => {
    try {
      if (Platform.OS === 'web') {
        const result = await ImagePicker.launchCameraAsync({
          mediaTypes: ['images'],
          quality: purpose === 'receipt' ? 0.8 : 0.9,
        });
        if (result.canceled || !result.assets?.[0]?.uri) return null;
        const photo = result.assets[0];
        saveBrowserPhoto(photo, purpose);
        return photo;
      }

      const cameraPermission = await ImagePicker.requestCameraPermissionsAsync();
      if (!cameraPermission.granted) {
        Alert.alert('Camera permission needed', 'Allow camera access to take a photo.');
        return;
      }
      const libraryPermission = await MediaLibrary.requestPermissionsAsync(true, []);
      if (libraryPermission.status !== 'granted') {
        Alert.alert('Photo permission needed', 'Allow PaisaReminder to save photos to your gallery.');
        return null;
      }

      const result = await ImagePicker.launchCameraAsync({
        mediaTypes: ['images'],
        quality: purpose === 'receipt' ? 0.8 : 0.9,
      });
      if (result.canceled) return;
      const photo = result.assets[0];
      if (!photo?.uri) {
        Alert.alert('Photo unavailable', 'The camera did not return a photo. Please try again.');
        return null;
      }

      await MediaLibrary.saveToLibraryAsync(photo.uri);
      return photo;
    } catch (error) {
      Alert.alert(
        `Could not save ${purpose}`,
        error instanceof Error ? error.message : 'Please try taking the photo again.',
      );
      return null;
    }
  };

  const captureReceipt = async () => {
    const photo = await captureAndSavePhoto('receipt');
    if (!photo) return;
    setReceiptCount((count) => count + 1);
    Alert.alert(
      'Receipt saved',
      Platform.OS === 'web'
        ? 'The receipt photo was downloaded to your device.'
        : 'The receipt photo is saved in your gallery.',
    );
  };

  const capturePersonalPhoto = async () => {
    const photo = await captureAndSavePhoto('photo');
    if (!photo) return;
    if (Platform.OS === 'web') {
      try {
        if (!(await shareBrowserPhoto(photo))) {
          Alert.alert('Photo saved', 'The photo was downloaded, but this browser cannot share files.');
        }
      } catch (error) {
        if (error instanceof Error && error.name === 'AbortError') return;
        Alert.alert(
          'Photo saved',
          error instanceof Error
            ? `The photo was downloaded, but sharing failed: ${error.message}`
            : 'The photo was downloaded, but sharing failed.',
        );
      }
      return;
    }
    try {
      if (!(await Sharing.isAvailableAsync())) {
        Alert.alert('Photo saved', 'The photo is in your gallery, but sharing is unavailable on this device.');
        return;
      }
      try {
        await Sharing.shareAsync(photo.uri, {
          dialogTitle: 'Share photo',
          mimeType: photo.mimeType ?? 'image/jpeg',
        });
      } catch {
        Alert.alert('Photo saved', 'The photo is in your gallery, but the share sheet could not be opened.');
      }
    } catch (error) {
      Alert.alert(
        'Photo saved',
        error instanceof Error
          ? `The photo is in your gallery, but sharing failed: ${error.message}`
          : 'The photo is in your gallery, but sharing failed.',
      );
    }
  };

  const openCustomerForm = (customer?: Customer) => {
    setEditingCustomerId(customer?.id ?? null);
    setCustomerName(customer?.name ?? '');
    setCustomerPhone(customer?.phone ?? '');
    setCustomerAmount('');
    setCustomerDueDate(customer?.dueDate ?? '');
    setCustomerReminderChannel(customer?.reminderChannel ?? 'whatsapp');
    const language = customer?.reminderLanguage ?? 'en';
    setCustomerReminderLanguage(language);
    setCustomerReminderMessage(customer?.reminderMessage ?? defaultReminderMessage(language));
    setCustomerWhatsAppOptIn(customer?.whatsappOptIn ?? false);
    setSelectedCustomer(null);
    setCustomerModalOpen(true);
  };

  const generateAiReminderDraft = async () => {
    if (aiDraftLoading) return;
    if (!authToken) {
      Alert.alert('Sign in required', 'Sign in before creating an AI reminder draft.');
      return;
    }

    setAiDraftLoading(true);
    try {
      const response = await fetch(`${apiUrl}/api/ai/reminder-draft`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${authToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ language: customerReminderLanguage, tone: 'polite' }),
      });
      const data = await readApiJson<{ draft?: string; error?: string }>(
        response,
        'The AI service returned an invalid response.',
      );
      if (!response.ok || typeof data.draft !== 'string') {
        throw new Error(data.error ?? 'Could not create an AI reminder draft.');
      }
      setCustomerReminderMessage(data.draft);
    } catch (error) {
      Alert.alert(
        'AI draft unavailable',
        error instanceof Error ? error.message : 'Could not reach the AI service. Please try again.',
      );
    } finally {
      setAiDraftLoading(false);
    }
  };

  const synchronizeReminder = async (customer: Customer) => {
    if (!authToken) throw new Error('Sign in again before scheduling a reminder.');
    const shouldSchedule =
      customer.balance > 0 &&
      Boolean(customer.dueDate) &&
      customer.reminderChannel !== 'manual';
    const url = `${apiUrl}/api/reminders/${encodeURIComponent(customer.id)}`;
    const response = await fetch(url, {
      method: shouldSchedule ? 'PUT' : 'DELETE',
      headers: {
        Authorization: `Bearer ${authToken}`,
        ...(shouldSchedule ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(shouldSchedule
        ? {
            body: JSON.stringify({
              name: customer.name,
              phone: customer.phone,
              amount: customer.balance,
              dueDate: customer.dueDate,
              reminderAt: parseDueDate(customer.dueDate ?? '')?.toISOString(),
              channel: customer.reminderChannel,
              language: customer.reminderLanguage ?? 'en',
              message: renderReminderMessage(customer),
              whatsappOptIn: customer.whatsappOptIn === true,
            }),
          }
        : {}),
    });
    const data: { error?: string } = response.status === 204
      ? {}
      : await readApiJson<{ error?: string }>(response, 'The reminder service returned an invalid response.');
    if (!response.ok) throw new Error(data.error ?? 'Could not update the scheduled reminder.');
    return {
      ...customer,
      reminderStatus: shouldSchedule ? 'scheduled' as const : undefined,
    };
  };

  const saveCustomer = async () => {
    if (customerSaving) return;
    const name = customerName.trim();
    const phone = normalizePhoneNumber(customerPhone);
    const existing = editingCustomerId
      ? customers.find((customer) => customer.id === editingCustomerId)
      : undefined;
    const initialAmount = customerAmount.trim() ? Number(customerAmount) : 0;
    const dueDate = customerDueDate.trim();
    if (!name) {
      Alert.alert('Missing details', 'Add a customer name to continue.');
      return;
    }
    if (!phone) {
      Alert.alert('Invalid phone number', 'Enter a valid phone number with its country code.');
      return;
    }
    if (!existing && (!Number.isFinite(initialAmount) || initialAmount < 0 || initialAmount > 1_000_000_000)) {
      Alert.alert('Invalid amount', 'Enter a valid opening balance, or leave it at zero.');
      return;
    }
    if (!existing && initialAmount > 0 && Math.round(initialAmount) <= 0) {
      Alert.alert('Invalid amount', 'Enter an opening balance of at least ₹1.');
      return;
    }
    if (dueDate && !parseDueDate(dueDate)) {
      Alert.alert('Invalid due date', 'Use a valid date in YYYY-MM-DD format.');
      return;
    }
    if (
      customerReminderChannel === 'whatsapp' &&
      dueDate &&
      (existing?.balance ?? Math.round(initialAmount)) > 0 &&
      !customerWhatsAppOptIn
    ) {
      Alert.alert('WhatsApp opt-in required', 'Only schedule WhatsApp reminders for customers who have explicitly opted in.');
      return;
    }
    setCustomerSaving(true);
    const reminderMessage =
      customerReminderMessage.trim() || defaultReminderMessage(customerReminderLanguage);
    const reminderConfigurationChanged = Boolean(
      !existing ||
      dueDate !== existing.dueDate ||
      customerReminderChannel !== existing.reminderChannel ||
      customerReminderLanguage !== existing.reminderLanguage ||
      reminderMessage !== (existing.reminderMessage ?? defaultReminderMessage(existing.reminderLanguage ?? 'en')),
    );
    const preserveAcceptedReminder =
      existing?.reminderStatus === 'accepted' && !reminderConfigurationChanged;
    const initials = name
      .split(/\s+/)
      .slice(0, 2)
      .map((part) => part[0]?.toUpperCase() ?? '')
      .join('');
    const history = existing?.history ?? [];
    const openingBalance = Math.round(initialAmount);
    const updated: Customer = {
      id: existing?.id ?? `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      name,
      phone,
      balance: existing?.balance ?? openingBalance,
      note: existing?.note ?? (openingBalance > 0 ? `Opening balance ${money(openingBalance)}` : 'New customer'),
      initials,
      color: existing?.color ?? '#D5E5DB',
      dueDate: dueDate || undefined,
      reminderChannel: customerReminderChannel,
      reminderLanguage: customerReminderLanguage,
      reminderMessage,
      whatsappOptIn: customerWhatsAppOptIn,
      reminderStatus: preserveAcceptedReminder ? 'accepted' : existing?.reminderStatus,
      history: !existing && openingBalance > 0
        ? [{
            id: `${Date.now()}-opening`,
            type: 'charge',
            amount: openingBalance,
            note: 'Opening balance',
            createdAt: new Date().toISOString(),
            balanceAfter: openingBalance,
          }]
        : history,
    };
    if (existing?.notificationId && Platform.OS !== 'web') {
      try {
        await Notifications.cancelScheduledNotificationAsync(existing.notificationId);
      } catch {
        Alert.alert('Could not update notification', 'The old device notification may still appear.');
      }
    }
    try {
      updated.notificationId = await scheduleOwnerNotification(updated);
    } catch (error) {
      Alert.alert(
        'Device notification not scheduled',
        error instanceof Error ? error.message : 'Allow notifications in device settings and try again.',
      );
    }
    setCustomers((current) => existing
      ? current.map((customer) => customer.id === existing.id ? updated : customer)
      : [updated, ...current]);
    setCustomerName('');
    setCustomerPhone('');
    setCustomerAmount('');
    setCustomerDueDate('');
    setCustomerReminderMessage(defaultReminderMessage('en'));
    setCustomerWhatsAppOptIn(false);
    setEditingCustomerId(null);
    setCustomerModalOpen(false);
    setFilter('All');
    setQuery('');
    if (
      updated.balance > 0 &&
      updated.dueDate &&
      updated.reminderChannel !== 'manual' &&
      !preserveAcceptedReminder
    ) {
      try {
        const scheduled = await synchronizeReminder(updated);
        setCustomers((current) => current.map((customer) => customer.id === scheduled.id ? scheduled : customer));
      } catch (error) {
        const failed = { ...updated, reminderStatus: 'failed' as const };
        setCustomers((current) => current.map((customer) => customer.id === failed.id ? failed : customer));
        Alert.alert(
          'Customer saved, reminder not scheduled',
          error instanceof Error ? error.message : 'The server could not schedule the reminder.',
        );
      }
    } else if (existing && authToken) {
      try {
        await synchronizeReminder(updated);
      } catch (error) {
        Alert.alert(
          'Customer saved, old reminder may remain active',
          error instanceof Error ? error.message : 'The server could not cancel the old reminder.',
        );
      }
    }
    setCustomerSaving(false);
  };

  const openEntryModal = (mode: 'charge' | 'payment', customer: Customer) => {
    setEntryMode(mode);
    setEntryAmount('');
    setEntryNote('');
    setEntryCustomer(customer);
    setSelectedCustomer(null);
    setEntryModalOpen(true);
  };

  const saveEntry = async () => {
    if (!entryCustomer || entrySaving) return;
    const amount = Number(entryAmount);
    if (!Number.isFinite(amount) || amount <= 0) {
      Alert.alert('Invalid amount', 'Enter an amount greater than zero.');
      return;
    }

    const roundedAmount = Math.round(amount);
    if (roundedAmount <= 0) {
      Alert.alert('Invalid amount', 'Enter an amount of at least ₹1.');
      return;
    }
    if (entryMode === 'payment' && roundedAmount > entryCustomer.balance) {
      Alert.alert('Payment is too large', `The outstanding balance is ${money(entryCustomer.balance)}.`);
      return;
    }
    setEntrySaving(true);
    const nextBalance =
      entryMode === 'charge'
        ? entryCustomer.balance + roundedAmount
        : Math.max(0, entryCustomer.balance - roundedAmount);
    const note = entryNote.trim();
    const updated: Customer = {
      ...entryCustomer,
      balance: nextBalance,
      history: [
        ...(entryCustomer.history ?? []),
        {
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          type: entryMode,
          amount: roundedAmount,
          note: note || (entryMode === 'charge' ? 'Charge added' : 'Payment received'),
          createdAt: new Date().toISOString(),
          balanceAfter: nextBalance,
        },
      ],
      note: note
        ? `${entryMode === 'charge' ? 'Added' : 'Received'} ₹${roundedAmount.toLocaleString('en-IN')} · ${note}`
        : entryMode === 'charge'
          ? `Charged ₹${roundedAmount.toLocaleString('en-IN')} today`
          : `Payment ₹${roundedAmount.toLocaleString('en-IN')} received today`,
      reminderStatus: nextBalance === 0 ? undefined : entryCustomer.reminderStatus,
    };

    if (entryCustomer.notificationId && Platform.OS !== 'web') {
      try {
        await Notifications.cancelScheduledNotificationAsync(entryCustomer.notificationId);
      } catch {
        Alert.alert('Could not update notification', 'The old device notification may still appear.');
      }
    }
    try {
      updated.notificationId = await scheduleOwnerNotification(updated);
    } catch (error) {
      Alert.alert(
        'Device notification not updated',
        error instanceof Error ? error.message : 'The payment notification could not be updated.',
      );
    }
    setCustomers((current) =>
      current.map((customer) => (customer.id === updated.id ? updated : customer)),
    );
    setEntryCustomer(updated);
    if (selectedCustomer?.id === updated.id) setSelectedCustomer(updated);
    setEntryModalOpen(false);

    if (authToken && (nextBalance === 0 || entryCustomer.reminderStatus === 'scheduled')) {
      try {
        const synchronized = await synchronizeReminder(updated);
        setCustomers((current) => current.map((customer) => customer.id === synchronized.id ? synchronized : customer));
      } catch (error) {
        Alert.alert(
          'Payment saved, reminder may be outdated',
          error instanceof Error ? error.message : 'The server could not update the scheduled reminder.',
        );
      }
    }

    if (!authToken) {
      setEntrySaving(false);
      Alert.alert('Entry saved, SMS not sent', 'Your sign-in session is missing. Sign in again before sending customer updates.');
      return;
    }

    try {
      const response = await fetch(`${apiUrl}/api/notifications/ledger-entry`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${authToken}`,
        },
        body: JSON.stringify({
          phone: updated.phone,
          entryType: entryMode,
          amount: roundedAmount,
          balance: nextBalance,
        }),
      });
      const data: { error?: string } = await response.json();
      if (!response.ok) throw new Error(data.error ?? 'MSG91 could not send the customer update.');
      Alert.alert(
        'Entry saved & SMS requested',
        'MSG91 accepted the customer update. Delivery may take a little time.',
      );
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'Could not reach the SMS service.';
      Alert.alert(
        'Entry saved, SMS not sent',
        `${reason}\n\nYou can still message the customer from their contact details.`,
      );
    } finally {
      setEntrySaving(false);
    }
  };

  const deleteCustomer = (customer: Customer) => {
    Alert.alert(
      'Remove customer?',
      `Remove ${customer.name} and their khata entry?`,
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Remove',
          style: 'destructive',
          onPress: () => {
            setCustomers((current) => current.filter((item) => item.id !== customer.id));
            setSelectedCustomer(null);
            if (customer.notificationId && Platform.OS !== 'web') {
              void Notifications.cancelScheduledNotificationAsync(customer.notificationId).catch(() => {
                Alert.alert('Could not cancel device notification', 'A previously scheduled notification may still appear.');
              });
            }
            if (authToken) {
              void fetch(`${apiUrl}/api/reminders/${encodeURIComponent(customer.id)}`, {
                method: 'DELETE',
                headers: { Authorization: `Bearer ${authToken}` },
              }).then(async (response) => {
                if (!response.ok && response.status !== 404) {
                  const data = await readApiJson<{ error?: string }>(
                    response,
                    'The reminder service returned an invalid response.',
                  );
                  throw new Error(data.error ?? 'Could not cancel the scheduled reminder.');
                }
              }).catch((error: unknown) => {
                Alert.alert(
                  'Customer removed, server reminder may remain active',
                  error instanceof Error ? error.message : 'The server could not cancel the old reminder.',
                );
              });
            }
          },
        },
      ],
    );
  };

  const sendReminder = async (customer: Customer, channel: Exclude<ReminderChannel, 'manual'>) => {
    if (customer.balance <= 0) {
      Alert.alert('No payment due', 'This customer has no outstanding balance to remind them about.');
      return;
    }
    if (!authToken) {
      Alert.alert('Sign in required', 'Sign in again before sending a reminder.');
      return;
    }
    if (channel === 'whatsapp' && !customer.whatsappOptIn) {
      Alert.alert('WhatsApp opt-in required', 'Only send WhatsApp reminders to customers who have explicitly opted in.');
      return;
    }
    try {
      const response = await fetch(`${apiUrl}/api/reminders/${encodeURIComponent(customer.id)}/send`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${authToken}`,
        },
        body: JSON.stringify({
          name: customer.name,
          phone: customer.phone,
          amount: customer.balance,
          dueDate: customer.dueDate,
          language: customer.reminderLanguage ?? 'en',
          message: renderReminderMessage(customer),
          channel,
          whatsappOptIn: customer.whatsappOptIn === true,
        }),
      });
      const data = await readApiJson<{ error?: string; accepted?: boolean }>(
        response,
        'The reminder service returned an invalid response.',
      );
      if (!response.ok || !data.accepted) {
        throw new Error(data.error ?? 'The provider did not accept the reminder.');
      }
      if (customer.reminderStatus === 'scheduled' && customer.reminderChannel === channel) {
        const accepted = { ...customer, reminderStatus: 'accepted' as const };
        setCustomers((current) => current.map((item) => item.id === accepted.id ? accepted : item));
        setSelectedCustomer((current) => current?.id === accepted.id ? accepted : current);
      }
      Alert.alert('Provider accepted reminder', 'The message was accepted by the provider; delivery is not confirmed.');
    } catch (error) {
      Alert.alert(
        'Reminder not sent',
        error instanceof Error ? error.message : 'Could not reach the messaging provider.',
      );
    }
  };

  if (
    !themeReady ||
    !authReady ||
    !profileReady ||
    (authUser !== null && (!storageReady || loadedUserId !== authUser.id))
  ) {
    return (
      <SafeAreaView style={styles.loadingScreen}>
        <StatusBar style={darkMode ? 'light' : 'dark'} />
        <ActivityIndicator size="large" color="#176B50" />
        <Text style={styles.loadingText}>Opening your khata…</Text>
      </SafeAreaView>
    );
  }

  if (!authUser) {
    return (
      <SafeAreaView style={styles.loginScreen}>
        <StatusBar style={darkMode ? 'light' : 'dark'} />
        <ScrollView
          contentContainerStyle={styles.loginContent}
          keyboardShouldPersistTaps="handled"
        >
          <View style={styles.loginBrand}>
            <View style={styles.loginBrandCopy}>
              <View style={styles.brandMark}><Text style={styles.brandMarkText}>ह</Text></View>
              <Text style={styles.brandName}>PaisaReminder</Text>
            </View>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Switch to ${darkMode ? 'light' : 'dark'} theme`}
              onPress={toggleTheme}
              style={styles.themeToggle}
            >
              <Text style={styles.themeToggleText}>{darkMode ? '☀' : '☾'}</Text>
            </Pressable>
          </View>
          <View style={styles.loginHero}>
            <View style={styles.loginSparkle}><Text style={styles.loginSparkleText}>✦</Text></View>
            <Text style={styles.loginTitle}>
              {emailAuthMode === 'password' && authMode === 'register'
                ? 'A smarter khata\nstarts here.'
                : 'Your business,\nin good hands.'}
            </Text>
            <Text style={styles.loginSubtitle}>
              {emailAuthMode === 'otp'
                ? 'Get a one-time sign-in code in your email inbox.'
                : authMode === 'login'
                  ? 'Sign in to pick up right where your business left off.'
                  : 'Create your account and keep every customer balance in one place.'}
            </Text>
          </View>
          <View style={styles.authForm}>
            {emailAuthMode === 'otp' ? (
              <>
                <Text style={styles.inputLabel}>EMAIL ADDRESS</Text>
                <TextInput
                  accessibilityLabel="Email address"
                  autoCapitalize="none"
                  autoComplete="email"
                  editable={!emailOtpRequested}
                  keyboardType="email-address"
                  onChangeText={setAuthEmail}
                  onSubmitEditing={() => void requestEmailCode()}
                  placeholder="you@yourshop.com"
                  placeholderTextColor={darkMode ? '#738278' : '#A0AAA3'}
                  returnKeyType="done"
                  style={styles.formInput}
                  textContentType="emailAddress"
                  value={authEmail}
                />
                {emailOtpRequested ? (
                  <>
                    <Text style={styles.inputLabel}>6-DIGIT EMAIL OTP</Text>
                    <TextInput
                      accessibilityLabel="6-digit email verification code"
                      autoCapitalize="none"
                      autoComplete="one-time-code"
                      keyboardType="number-pad"
                      maxLength={6}
                      onChangeText={setEmailOtpCode}
                      onSubmitEditing={() => void verifyEmailCode()}
                      placeholder="Enter code"
                      placeholderTextColor={darkMode ? '#738278' : '#A0AAA3'}
                      returnKeyType="done"
                      style={styles.formInput}
                      textContentType="oneTimeCode"
                      value={emailOtpCode}
                    />
                    <Text style={styles.authPhoneHelper}>Check your inbox for the 6-digit code.</Text>
                  </>
                ) : (
                  <Text style={styles.authPhoneHelper}>We’ll email you a code that expires in 10 minutes.</Text>
                )}
                {authError ? <Text accessibilityRole="alert" style={styles.authError}>{authError}</Text> : null}
                <Pressable
                  accessibilityRole="button"
                  disabled={authBusy}
                  onPress={() => void (emailOtpRequested ? verifyEmailCode() : requestEmailCode())}
                  style={[styles.authButton, authBusy && styles.disabledButton]}
                >
                  {authBusy ? (
                    <ActivityIndicator color="#FFFFFF" />
                  ) : (
                    <Text style={styles.authButtonText}>
                      {emailOtpRequested ? 'Verify & sign in  →' : 'Send email OTP  →'}
                    </Text>
                  )}
                </Pressable>
                {emailOtpRequested ? (
                  <View style={styles.authSecondaryActions}>
                    <Pressable disabled={authBusy} onPress={() => void requestEmailCode()}>
                      <Text style={styles.authSwitchAction}>Resend code</Text>
                    </Pressable>
                    <Pressable
                      disabled={authBusy}
                      onPress={() => {
                        setEmailOtpRequested(false);
                        setEmailOtpCode('');
                        setAuthError('');
                      }}
                    >
                      <Text style={styles.authSwitchAction}>Change email</Text>
                    </Pressable>
                  </View>
                ) : null}
                <Text style={styles.authSecurityNote}>
                  Signing in with a code creates your account the first time.
                </Text>
                <Pressable onPress={useEmailPassword} style={styles.emailFallbackLink}>
                  <Text style={styles.authSwitchAction}>Use email and password instead</Text>
                </Pressable>
              </>
            ) : (
              <>
                <Text style={styles.inputLabel}>EMAIL ADDRESS</Text>
                <TextInput
                  autoCapitalize="none"
                  autoComplete="email"
                  keyboardType="email-address"
                  onChangeText={setAuthEmail}
                  placeholder="you@yourshop.com"
                  placeholderTextColor={darkMode ? '#738278' : '#A0AAA3'}
                  returnKeyType="next"
                  style={styles.formInput}
                  textContentType="emailAddress"
                  value={authEmail}
                />
                <Text style={styles.inputLabel}>PASSWORD</Text>
                <View style={styles.passwordInputWrap}>
                  <TextInput
                    autoCapitalize="none"
                    autoComplete={authMode === 'login' ? 'current-password' : 'new-password'}
                    onChangeText={setAuthPassword}
                    onSubmitEditing={() => void submitAuthentication()}
                    placeholder={authMode === 'register' ? 'At least 10 characters' : 'Enter your password'}
                    placeholderTextColor={darkMode ? '#738278' : '#A0AAA3'}
                    returnKeyType="done"
                    secureTextEntry={!showPassword}
                    style={styles.passwordInput}
                    textContentType={authMode === 'login' ? 'password' : 'newPassword'}
                    value={authPassword}
                  />
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={showPassword ? 'Hide password' : 'Show password'}
                    onPress={() => setShowPassword((visible) => !visible)}
                    style={styles.showPasswordButton}
                  >
                    <Text style={styles.showPasswordText}>{showPassword ? 'Hide' : 'Show'}</Text>
                  </Pressable>
                </View>
                {authError ? <Text accessibilityRole="alert" style={styles.authError}>{authError}</Text> : null}
                <Pressable
                  accessibilityRole="button"
                  disabled={authBusy}
                  onPress={() => void submitAuthentication()}
                  style={[styles.authButton, authBusy && styles.disabledButton]}
                >
                  {authBusy ? (
                    <ActivityIndicator color="#FFFFFF" />
                  ) : (
                    <Text style={styles.authButtonText}>
                      {authMode === 'login' ? 'Sign in securely  →' : 'Create my account  →'}
                    </Text>
                  )}
                </Pressable>
                <View style={styles.authSwitchRow}>
                  <Text style={styles.authSwitchLabel}>
                    {authMode === 'login' ? 'New to PaisaReminder?' : 'Already have an account?'}
                  </Text>
                  <Pressable
                    onPress={() => {
                      setAuthMode((mode) => (mode === 'login' ? 'register' : 'login'));
                      setAuthError('');
                    }}
                  >
                    <Text style={styles.authSwitchAction}>
                      {authMode === 'login' ? ' Create account' : ' Sign in'}
                    </Text>
                  </Pressable>
                </View>
                <Text style={styles.authSecurityNote}>
                  Your password is securely hashed. Your khata stays on this device.
                </Text>
                <Pressable onPress={useEmailOtp} style={styles.emailFallbackLink}>
                  <Text style={styles.authSwitchAction}>Sign in with email OTP instead</Text>
                </Pressable>
              </>
            )}
          </View>
        </ScrollView>
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={styles.safeArea}>
      <StatusBar style={darkMode ? 'light' : 'dark'} />
      <ScrollView
        ref={dashboardScrollRef}
        contentContainerStyle={styles.content}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
      >
        <View style={styles.header}>
          <View style={styles.brand}>
            <View style={styles.brandMark}><Text style={styles.brandMarkText}>ह</Text></View>
            <View>
              <Text style={styles.brandName}>PaisaReminder</Text>
              <Text style={styles.brandCaption}>YOUR DAILY LEDGER</Text>
            </View>
          </View>
          <View style={styles.headerActions}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Switch to ${darkMode ? 'light' : 'dark'} theme`}
              onPress={toggleTheme}
              style={styles.themeToggle}
            >
              <Text style={styles.themeToggleText}>{darkMode ? '☀' : '☾'}</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Edit profile"
              onPress={openProfileEditor}
              style={styles.profileButton}
            >
              {profileAvatar ? (
                <Image source={{ uri: profileAvatar }} style={styles.profileImage} />
              ) : (
                <Text style={styles.profileInitial}>{authUserLabel[0]?.toUpperCase() ?? 'H'}</Text>
              )}
            </Pressable>
          </View>
        </View>

        <View style={styles.greetingRow}>
          <View>
            <Text style={styles.greeting}>Namaste 👋</Text>
            <Text style={styles.greetingSub}>{authUserLabel}</Text>
          </View>
          <View style={styles.todayPill}><Text style={styles.todayText}>TODAY</Text></View>
        </View>

        <View style={styles.balanceCard}>
          <View style={styles.balanceTop}>
            <View>
              <Text style={styles.cardEyebrow}>TOTAL TO RECEIVE</Text>
              <Text style={styles.balanceAmount}>{money(totalDue)}</Text>
            </View>
            <View style={styles.balanceIcon}><Text style={styles.balanceIconText}>↗</Text></View>
          </View>
          <View style={styles.balanceDivider} />
          <View style={styles.balanceBottom}>
            <View style={styles.balanceFootnote}>
              <View style={styles.liveDot} />
              <Text style={styles.balanceFootnoteText}>From {dueCount} customers</Text>
            </View>
            <Text style={styles.balanceHint}>Keep your khata up to date</Text>
          </View>
        </View>

        <Pressable
          accessibilityRole="button"
          onPress={() => setQuickEntryOpen(true)}
          style={styles.quickEntryButton}
        >
          <View style={styles.quickEntryIcon}><Text style={styles.quickEntryIconText}>⚡</Text></View>
          <View style={styles.quickEntryCopy}>
            <Text style={styles.quickEntryTitle}>Quick entry</Text>
            <Text style={styles.quickEntrySubtitle}>Add a charge or payment in seconds</Text>
          </View>
          <Text style={styles.quickEntryArrow}>→</Text>
        </Pressable>

        <View style={styles.actionRow}>
          <ActionTile icon="＋" label="Add customer" color="#E5F3EA" darkMode={darkMode} onPress={() => openCustomerForm()} />
          <ActionTile icon="📷" label="Receipt photo" color="#F6EDDD" darkMode={darkMode} onPress={captureReceipt} />
          <ActionTile icon="📸" label="Camera" color="#E5EBF6" darkMode={darkMode} onPress={capturePersonalPhoto} />
          <ActionTile icon="👥" label="Customers" color="#E8E9F6" darkMode={darkMode} onPress={() => {
            setFilter('All');
            setQuery('');
            dashboardScrollRef.current?.scrollTo({ y: customerListOffset, animated: true });
          }} />
        </View>

        <View
          onLayout={(event) => setCustomerListOffset(event.nativeEvent.layout.y)}
          style={styles.sectionHeading}
        >
          <View>
            <Text style={styles.sectionTitle}>Your customers</Text>
            <Text style={styles.sectionSubtitle}>{customers.length} people in your khata</Text>
          </View>
          <Pressable onPress={() => openCustomerForm()} style={styles.addSmall}>
            <Text style={styles.addSmallText}>＋ Add</Text>
          </Pressable>
        </View>

        <View style={styles.searchBox}>
          <Text style={styles.searchIcon}>⌕</Text>
          <TextInput
            accessibilityLabel="Search customers"
            onChangeText={setQuery}
            placeholder="Search by name or phone"
            placeholderTextColor={darkMode ? '#738278' : '#9AA49D'}
            style={styles.searchInput}
            value={query}
          />
          {query ? <Pressable onPress={() => setQuery('')}><Text style={styles.clearSearch}>×</Text></Pressable> : null}
        </View>

        <View style={styles.filterRow}>
          {(['All', 'They owe', 'Settled'] as const).map((item) => (
            <Pressable
              key={item}
              onPress={() => setFilter(item)}
              style={[styles.filterChip, filter === item && styles.filterChipActive]}
            >
              <Text style={[styles.filterText, filter === item && styles.filterTextActive]}>{item}</Text>
            </Pressable>
          ))}
          {receiptCount > 0 ? <Text style={styles.receiptCount}>{receiptCount} receipt{receiptCount === 1 ? '' : 's'}</Text> : null}
        </View>

        <View style={styles.customerList}>
          {visibleCustomers.map((customer) => (
            <Pressable
              key={customer.id}
              onPress={() => setSelectedCustomer(customer)}
              style={styles.customerCard}
            >
              <View style={[styles.avatar, { backgroundColor: customer.color }]}>
                <Text style={styles.avatarText}>{customer.initials}</Text>
              </View>
              <View style={styles.customerInfo}>
                <Text style={styles.customerName}>{customer.name}</Text>
                <Text style={styles.customerNote}>
                  {customer.note}{customer.dueDate ? ` · Due ${formatReminderDate(customer.dueDate)}` : ''}
                </Text>
              </View>
              <View style={styles.customerBalanceWrap}>
                <Text style={[styles.customerBalance, customer.balance === 0 && styles.settledBalance]}>
                  {customer.balance === 0 ? 'Settled' : money(customer.balance)}
                </Text>
                {customer.balance > 0 ? <Text style={styles.balanceLabel}>they owe you</Text> : null}
              </View>
              <Text style={styles.chevron}>›</Text>
            </Pressable>
          ))}
          {visibleCustomers.length === 0 ? (
            <View style={styles.emptyState}>
              <Text style={styles.emptyTitle}>No customers found</Text>
              <Text style={styles.emptySubtitle}>Try another search or add a new customer.</Text>
            </View>
          ) : null}
        </View>

        <View style={styles.footer}><Text style={styles.footerText}>A clearer khata, one day at a time 🌱</Text></View>
      </ScrollView>

      <Modal animationType="slide" transparent visible={quickEntryOpen} onRequestClose={() => setQuickEntryOpen(false)}>
        <View style={styles.modalBackdrop}>
          <View style={styles.sheet}>
            <View style={styles.sheetHandle} />
            <View style={styles.sheetHeading}>
              <View>
                <Text style={styles.sheetTitle}>Quick entry</Text>
                <Text style={styles.sheetSubtitle}>Choose an action and customer</Text>
              </View>
              <Pressable accessibilityLabel="Close" onPress={() => setQuickEntryOpen(false)} style={styles.closeButton}>
                <Text style={styles.closeText}>×</Text>
              </Pressable>
            </View>
            <View style={styles.quickModeRow}>
              {(['charge', 'payment'] as const).map((mode) => (
                <Pressable
                  accessibilityRole="button"
                  key={mode}
                  onPress={() => setEntryMode(mode)}
                  style={[styles.quickModeButton, entryMode === mode && styles.quickModeButtonActive]}
                >
                  <Text style={[styles.quickModeText, entryMode === mode && styles.quickModeTextActive]}>
                    {mode === 'charge' ? '＋ Add charge' : '₹ Record payment'}
                  </Text>
                </Pressable>
              ))}
            </View>
            {customers.length > 0 ? (
              <ScrollView style={styles.quickCustomerList} keyboardShouldPersistTaps="handled">
                {customers.map((customer) => (
                  <Pressable
                    accessibilityRole="button"
                    key={customer.id}
                    onPress={() => {
                      setQuickEntryOpen(false);
                      openEntryModal(entryMode, customer);
                    }}
                    style={styles.quickCustomerRow}
                  >
                    <View style={[styles.avatar, { backgroundColor: customer.color }]}>
                      <Text style={styles.avatarText}>{customer.initials}</Text>
                    </View>
                    <View style={styles.quickCustomerInfo}>
                      <Text style={styles.customerName}>{customer.name}</Text>
                      <Text style={styles.customerNote}>{customer.phone}</Text>
                    </View>
                    <Text style={styles.quickCustomerBalance}>
                      {customer.balance === 0 ? 'Settled' : money(customer.balance)}
                    </Text>
                  </Pressable>
                ))}
              </ScrollView>
            ) : (
              <View style={styles.quickEmptyState}>
                <Text style={styles.emptyTitle}>Add a customer first</Text>
                <Text style={styles.emptySubtitle}>Your quick entries need a customer ledger.</Text>
                <Pressable
                  onPress={() => {
                    setQuickEntryOpen(false);
                    openCustomerForm();
                  }}
                  style={styles.quickAddCustomerButton}
                >
                  <Text style={styles.saveButtonText}>＋ Add customer</Text>
                </Pressable>
              </View>
            )}
          </View>
        </View>
      </Modal>

      <Modal animationType="slide" transparent visible={customerModalOpen} onRequestClose={() => setCustomerModalOpen(false)}>
        <View style={styles.modalBackdrop}>
          <View style={[styles.sheet, styles.formSheet]}>
            <View style={styles.sheetHandle} />
            <ScrollView keyboardShouldPersistTaps="handled" style={styles.formScroll}>
              <View style={styles.sheetHeading}>
                <View>
                  <Text style={styles.sheetTitle}>{editingCustomerId ? 'Edit customer' : 'Add a customer'}</Text>
                  <Text style={styles.sheetSubtitle}>Manage their balance and payment reminders</Text>
                </View>
                <Pressable accessibilityLabel="Close" onPress={() => setCustomerModalOpen(false)} style={styles.closeButton}>
                  <Text style={styles.closeText}>×</Text>
                </Pressable>
              </View>
              <Text style={styles.inputLabel}>CUSTOMER NAME</Text>
              <TextInput
                autoCapitalize="words"
                maxLength={120}
                onChangeText={setCustomerName}
                placeholder="e.g. Rohan Kumar"
                placeholderTextColor={darkMode ? '#738278' : '#A0AAA3'}
                style={styles.formInput}
                value={customerName}
              />
              <Text style={styles.inputLabel}>PHONE NUMBER</Text>
              <TextInput
                keyboardType="phone-pad"
                maxLength={20}
                onChangeText={setCustomerPhone}
                placeholder="+91 98765 43210"
                placeholderTextColor={darkMode ? '#738278' : '#A0AAA3'}
                style={styles.formInput}
                value={customerPhone}
              />
              {!editingCustomerId ? (
                <>
                  <Text style={styles.inputLabel}>OPENING AMOUNT OWED (OPTIONAL)</Text>
                  <TextInput
                    keyboardType="decimal-pad"
                    maxLength={12}
                    onChangeText={setCustomerAmount}
                    placeholder="0"
                    placeholderTextColor={darkMode ? '#738278' : '#A0AAA3'}
                    style={styles.formInput}
                    value={customerAmount}
                  />
                </>
              ) : null}
              <Text style={styles.inputLabel}>PAYMENT DUE DATE (YYYY-MM-DD)</Text>
              <TextInput
                keyboardType="numbers-and-punctuation"
                maxLength={10}
                onChangeText={setCustomerDueDate}
                placeholder="2026-07-12"
                placeholderTextColor={darkMode ? '#738278' : '#A0AAA3'}
                style={styles.formInput}
                value={customerDueDate}
              />
              <Text style={styles.inputLabel}>AUTOMATIC REMINDER</Text>
              <View style={styles.reminderChoiceRow}>
                {([
                  ['whatsapp', 'WhatsApp API'],
                  ['sms', 'SMS'],
                  ['manual', 'Manual only'],
                ] as const).map(([channel, label]) => (
                  <Pressable
                    accessibilityRole="button"
                    key={channel}
                    onPress={() => setCustomerReminderChannel(channel)}
                    style={[
                      styles.reminderChoice,
                      customerReminderChannel === channel && styles.reminderChoiceActive,
                    ]}
                  >
                    <Text
                      style={[
                        styles.reminderChoiceText,
                        customerReminderChannel === channel && styles.reminderChoiceTextActive,
                      ]}
                    >
                      {label}
                    </Text>
                  </Pressable>
                ))}
              </View>
              <Pressable
                accessibilityRole="checkbox"
                accessibilityState={{ checked: customerWhatsAppOptIn }}
                onPress={() => setCustomerWhatsAppOptIn((checked) => !checked)}
                style={styles.optInRow}
              >
                <View style={[styles.optInCheck, customerWhatsAppOptIn && styles.optInCheckActive]}>
                  {customerWhatsAppOptIn ? <Text style={styles.optInCheckMark}>✓</Text> : null}
                </View>
                <Text style={styles.optInLabel}>Customer has opted in to WhatsApp reminders</Text>
              </Pressable>
              <Text style={styles.inputLabel}>MESSAGE LANGUAGE</Text>
              <View style={styles.reminderChoiceRow}>
                {(['en', 'hi'] as const).map((language) => (
                  <Pressable
                    accessibilityRole="button"
                    key={language}
                    onPress={() => {
                      setCustomerReminderLanguage(language);
                      setCustomerReminderMessage(defaultReminderMessage(language));
                    }}
                    style={[
                      styles.reminderChoice,
                      customerReminderLanguage === language && styles.reminderChoiceActive,
                    ]}
                  >
                    <Text
                      style={[
                        styles.reminderChoiceText,
                        customerReminderLanguage === language && styles.reminderChoiceTextActive,
                      ]}
                    >
                      {language === 'en' ? 'English' : 'Hindi'}
                    </Text>
                  </Pressable>
                ))}
              </View>
              <View style={styles.messageLabelRow}>
                <Text style={styles.inputLabel}>CUSTOM MESSAGE</Text>
                <Pressable
                  accessibilityRole="button"
                  disabled={aiDraftLoading || customerSaving}
                  onPress={() => void generateAiReminderDraft()}
                  style={[styles.aiDraftButton, (aiDraftLoading || customerSaving) && styles.disabledButton]}
                >
                  {aiDraftLoading ? (
                    <ActivityIndicator color="#176B50" size="small" />
                  ) : (
                    <Text style={styles.aiDraftText}>
                      {customerReminderLanguage === 'hi' ? 'AI से संदेश बनाएं' : 'Draft with AI'}
                    </Text>
                  )}
                </Pressable>
              </View>
              <Text style={styles.aiPrivacyNote}>
                {customerReminderLanguage === 'hi'
                  ? 'AI को केवल भाषा भेजी जाती है; ग्राहक की जानकारी आपके डिवाइस पर रहती है।'
                  : 'Only language and tone go to AI; customer details stay on your device.'}
              </Text>
              <TextInput
                multiline
                maxLength={500}
                onChangeText={setCustomerReminderMessage}
                placeholder="Use {name}, {amount}, and {dueDate} as placeholders"
                placeholderTextColor={darkMode ? '#738278' : '#A0AAA3'}
                style={[styles.formInput, styles.multilineInput]}
                value={customerReminderMessage}
              />
              <Pressable
                accessibilityRole="button"
                disabled={customerSaving}
                onPress={() => void saveCustomer()}
                style={[styles.saveButton, customerSaving && styles.disabledButton]}
              >
                <Text style={styles.saveButtonText}>
                  {customerSaving ? 'Saving…' : editingCustomerId ? 'Save customer' : 'Add to my khata'}
                </Text>
              </Pressable>
            </ScrollView>
          </View>
        </View>
      </Modal>

      <Modal animationType="slide" transparent visible={entryModalOpen} onRequestClose={() => setEntryModalOpen(false)}>
        <View style={styles.modalBackdrop}>
          <View style={styles.sheet}>
            <View style={styles.sheetHandle} />
            <View style={styles.sheetHeading}>
              <View>
                <Text style={styles.sheetTitle}>
                  {entryMode === 'charge' ? 'Add to balance' : 'Record payment'}
                </Text>
                <Text style={styles.sheetSubtitle}>{entryCustomer?.name}</Text>
              </View>
              <Pressable accessibilityLabel="Close" onPress={() => setEntryModalOpen(false)} style={styles.closeButton}>
                <Text style={styles.closeText}>×</Text>
              </Pressable>
            </View>
            <Text style={styles.inputLabel}>AMOUNT</Text>
            <TextInput
              keyboardType="decimal-pad"
              onChangeText={setEntryAmount}
              placeholder="0"
              placeholderTextColor={darkMode ? '#738278' : '#A0AAA3'}
              style={styles.formInput}
              value={entryAmount}
            />
            <Text style={styles.inputLabel}>NOTE (OPTIONAL)</Text>
            <TextInput
              onChangeText={setEntryNote}
              placeholder={entryMode === 'charge' ? 'e.g. Groceries' : 'e.g. Paid by cash'}
              placeholderTextColor={darkMode ? '#738278' : '#A0AAA3'}
              style={styles.formInput}
              value={entryNote}
            />
            <Pressable
              accessibilityRole="button"
              disabled={entrySaving}
              onPress={() => void saveEntry()}
              style={[styles.saveButton, entrySaving && styles.disabledButton]}
            >
              <Text style={styles.saveButtonText}>
                {entrySaving ? 'Sending update…' : entryMode === 'charge' ? 'Add amount' : 'Record payment'}
              </Text>
            </Pressable>
          </View>
        </View>
      </Modal>

      <Modal
        animationType="slide"
        transparent
        visible={profileModalOpen}
        onRequestClose={() => setProfileModalOpen(false)}
      >
        <View style={styles.modalBackdrop}>
          <View style={styles.sheet}>
            <View style={styles.sheetHandle} />
            <View style={styles.sheetHeading}>
              <View>
                <Text style={styles.sheetTitle}>Your profile</Text>
                <Text style={styles.sheetSubtitle}>Update the name and photo on your account.</Text>
              </View>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Close profile"
                onPress={() => setProfileModalOpen(false)}
                style={styles.closeButton}
              >
                <Text style={styles.closeText}>×</Text>
              </Pressable>
            </View>
            <Pressable
              accessibilityRole="button"
              onPress={() => void chooseProfilePhoto()}
              style={styles.profileAvatarEditor}
            >
              {profileDraftAvatar ? (
                <Image source={{ uri: profileDraftAvatar }} style={styles.profileAvatarImage} />
              ) : (
                <View style={styles.profileAvatarFallback}>
                  <Text style={styles.profileAvatarFallbackText}>
                    {profileDraftName.trim()[0]?.toUpperCase() ?? 'H'}
                  </Text>
                </View>
              )}
              <Text style={styles.profilePhotoAction}>
                {profileDraftAvatar ? 'Change photo' : 'Add profile photo'}
              </Text>
            </Pressable>
            <Text style={styles.inputLabel}>SIGN-IN ACCOUNT</Text>
            <View style={styles.profileAccountBox}>
              <Text style={styles.profileAccountValue}>
                {authUser?.email ?? authUser?.phone ?? 'Account information unavailable'}
              </Text>
            </View>
            <Text style={styles.profileHelpText}>Phone and email changes require sign-in verification.</Text>
            <Text style={styles.inputLabel}>DISPLAY NAME</Text>
            <TextInput
              autoCapitalize="words"
              maxLength={80}
              onChangeText={setProfileDraftName}
              placeholder="Your name"
              placeholderTextColor={darkMode ? '#738278' : '#A0AAA3'}
              style={styles.formInput}
              value={profileDraftName}
            />
            <Pressable
              accessibilityRole="button"
              disabled={profileSaving}
              onPress={() => void saveProfile()}
              style={[styles.saveButton, profileSaving && styles.disabledButton]}
            >
              {profileSaving ? (
                <ActivityIndicator color="#FFFFFF" />
              ) : (
                <Text style={styles.saveButtonText}>Save profile</Text>
              )}
            </Pressable>
            <Pressable
              accessibilityRole="button"
              disabled={profileSaving}
              onPress={() => {
                setProfileModalOpen(false);
                void signOut();
              }}
              style={styles.profileSignOutButton}
            >
              <Text style={styles.profileSignOutText}>Sign out</Text>
            </Pressable>
          </View>
        </View>
      </Modal>

      <Modal animationType="slide" transparent visible={selectedCustomer !== null} onRequestClose={() => setSelectedCustomer(null)}>
        <View style={styles.modalBackdrop}>
          <View style={[styles.sheet, styles.detailSheet]}>
            <View style={styles.sheetHandle} />
            <ScrollView style={styles.detailScroll} contentContainerStyle={styles.detailScrollContent}>
            {selectedCustomer ? (
              <>
                <View style={styles.contactHero}>
                  <View style={[styles.contactAvatar, { backgroundColor: selectedCustomer.color }]}>
                    <Text style={styles.contactAvatarText}>{selectedCustomer.initials}</Text>
                  </View>
                  <Text style={styles.sheetTitle}>{selectedCustomer.name}</Text>
                  <Text style={styles.contactPhone}>{selectedCustomer.phone}</Text>
                  <Text style={styles.contactDue}>
                    {selectedCustomer.balance === 0 ? 'All settled' : `${money(selectedCustomer.balance)} to receive`}
                  </Text>
                  {selectedCustomer.dueDate ? (
                    <Text style={styles.contactPhone}>Due {formatReminderDate(selectedCustomer.dueDate)}</Text>
                  ) : null}
                  {selectedCustomer.balance > 0 && selectedCustomer.dueDate ? (
                    <Text style={styles.reminderStatusText}>
                      {selectedCustomer.reminderStatus === 'scheduled'
                        ? `Automatic ${selectedCustomer.reminderChannel ?? 'message'} reminder scheduled`
                        : selectedCustomer.reminderStatus === 'sending'
                          ? 'Reminder is being sent'
                        : selectedCustomer.reminderStatus === 'accepted'
                          ? 'Provider accepted the reminder; delivery is not confirmed'
                          : selectedCustomer.reminderStatus === 'failed'
                            ? 'Automatic reminder is not scheduled'
                            : selectedCustomer.reminderChannel === 'manual'
                              ? 'Manual reminders only'
                              : 'Reminder setup pending'}
                    </Text>
                  ) : null}
                </View>
                <View style={styles.contactActions}>
                  <Pressable onPress={() => openContactAction(selectedCustomer.phone, 'call')} style={styles.contactAction}>
                    <Text style={styles.contactActionIcon}>☎</Text>
                    <Text style={styles.contactActionLabel}>Call</Text>
                  </Pressable>
                  <Pressable onPress={() => openContactAction(selectedCustomer.phone, 'message', renderReminderMessage(selectedCustomer))} style={styles.contactAction}>
                    <Text style={styles.contactActionIcon}>✉</Text>
                    <Text style={styles.contactActionLabel}>SMS app</Text>
                  </Pressable>
                  <Pressable onPress={() => void openWhatsAppChat(selectedCustomer.phone, renderReminderMessage(selectedCustomer))} style={styles.contactAction}>
                    <Text style={styles.contactActionIcon}>↗</Text>
                    <Text style={styles.contactActionLabel}>WhatsApp app</Text>
                  </Pressable>
                  <Pressable onPress={() => openEntryModal('charge', selectedCustomer)} style={styles.contactAction}>
                    <Text style={styles.contactActionIcon}>＋</Text>
                    <Text style={styles.contactActionLabel}>Charge</Text>
                  </Pressable>
                  <Pressable onPress={() => openEntryModal('payment', selectedCustomer)} style={styles.contactAction}>
                    <Text style={styles.contactActionIcon}>₹</Text>
                    <Text style={styles.contactActionLabel}>Payment</Text>
                  </Pressable>
                </View>
                <View style={styles.contactReminderActions}>
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => void sendReminder(selectedCustomer, 'whatsapp')}
                    style={styles.reminderSendButton}
                  >
                    <Text style={styles.reminderSendText}>Send WhatsApp API</Text>
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => void sendReminder(selectedCustomer, 'sms')}
                    style={styles.reminderSendButton}
                  >
                    <Text style={styles.reminderSendText}>Send SMS API</Text>
                  </Pressable>
                </View>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => openCustomerForm(selectedCustomer)}
                  style={styles.editCustomerButton}
                >
                  <Text style={styles.editCustomerText}>Edit customer & reminder</Text>
                </Pressable>
                <View style={styles.historySection}>
                  <Text style={styles.historyTitle}>Payment history</Text>
                  {selectedCustomer.history?.length ? (
                    [...selectedCustomer.history].reverse().map((entry) => (
                      <View key={entry.id} style={styles.historyRow}>
                        <View style={styles.historyCopy}>
                          <Text style={styles.historyLabel}>
                            {entry.type === 'charge' ? 'Amount added' : 'Payment received'} · {entry.note}
                          </Text>
                          <Text style={styles.historyDate}>
                            {new Date(entry.createdAt).toLocaleString('en-IN', {
                              day: 'numeric',
                              month: 'short',
                              year: 'numeric',
                              hour: 'numeric',
                              minute: '2-digit',
                            })}
                          </Text>
                        </View>
                        <Text style={styles.historyAmount}>
                          {entry.type === 'charge' ? '+' : '−'}{money(entry.amount)}
                        </Text>
                      </View>
                    ))
                  ) : (
                    <Text style={styles.historyDate}>No payments recorded yet.</Text>
                  )}
                </View>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => deleteCustomer(selectedCustomer)}
                  style={styles.deleteCustomerButton}
                >
                  <Text style={styles.deleteCustomerText}>Remove customer</Text>
                </Pressable>
                <Pressable onPress={() => setSelectedCustomer(null)} style={styles.closeSheetButton}>
                  <Text style={styles.closeSheetText}>Done</Text>
                </Pressable>
              </>
            ) : null}
            </ScrollView>
          </View>
        </View>
      </Modal>
    </SafeAreaView>
  );
}

function createStyles(themeMode: ThemeMode) {
  const dark = themeMode === 'dark';
  const colors = {
    app: dark ? '#111814' : '#F7F8F4',
    surface: dark ? '#1B2520' : '#FFFFFF',
    surfaceRaised: dark ? '#202C25' : '#FAFBF8',
    surfaceMuted: dark ? '#26332B' : '#EEF1ED',
    surfaceSoft: dark ? '#24342A' : '#E5F1E9',
    text: dark ? '#E5EEE7' : '#18352A',
    textStrong: dark ? '#E2ECE5' : '#1C382C',
    body: dark ? '#C3CEC6' : '#43564B',
    muted: dark ? '#A0ADA4' : '#819087',
    subtle: dark ? '#89978E' : '#87938B',
    border: dark ? '#35433A' : '#EDF0EC',
    inputBorder: dark ? '#3A4A40' : '#E1E8E1',
    positive: dark ? '#7BCB98' : '#26734F',
    danger: dark ? '#F0A5A0' : '#A8443D',
    accentText: dark ? '#70C492' : '#28704F',
  };
  return StyleSheet.create({
  safeArea: { flex: 1, backgroundColor: colors.app },
  loadingScreen: { flex: 1, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.app },
  loadingText: { color: colors.muted, fontSize: 12, marginTop: 13 },
  loginScreen: { flex: 1, backgroundColor: colors.app },
  loginContent: { flexGrow: 1, justifyContent: 'center', paddingHorizontal: 24, paddingVertical: 28, width: '100%', maxWidth: 520, alignSelf: 'center' },
  loginBrand: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 34 },
  loginBrandCopy: { flexDirection: 'row', alignItems: 'center', gap: 11 },
  loginHero: { marginBottom: 26 },
  loginSparkle: { width: 36, height: 36, borderRadius: 13, backgroundColor: colors.surfaceSoft, alignItems: 'center', justifyContent: 'center', marginBottom: 15 },
  loginSparkleText: { color: colors.accentText, fontSize: 20 },
  loginTitle: { color: colors.text, fontSize: 33, lineHeight: 39, fontWeight: '800', letterSpacing: -1 },
  loginSubtitle: { color: colors.muted, fontSize: 13, lineHeight: 19, marginTop: 12, maxWidth: 330 },
  authForm: { backgroundColor: colors.surface, borderRadius: 20, borderWidth: 1, borderColor: colors.border, padding: 18 },
  passwordInputWrap: { height: 49, flexDirection: 'row', alignItems: 'center', borderRadius: 12, borderWidth: 1, borderColor: colors.inputBorder, backgroundColor: colors.surface, marginBottom: 8 },
  passwordInput: { flex: 1, height: '100%', paddingHorizontal: 13, color: colors.text, fontSize: 13 },
  showPasswordButton: { paddingHorizontal: 12, paddingVertical: 10 },
  showPasswordText: { color: colors.accentText, fontSize: 11, fontWeight: '700' },
  authPhoneHelper: { color: colors.subtle, fontSize: 10, lineHeight: 15, marginTop: -1, marginBottom: 7 },
  authError: { color: colors.danger, fontSize: 11, lineHeight: 16, marginTop: 5, marginBottom: 4 },
  authButton: { minHeight: 51, borderRadius: 14, backgroundColor: '#176B50', alignItems: 'center', justifyContent: 'center', marginTop: 13 },
  authButtonText: { color: '#FFFFFF', fontSize: 13, fontWeight: '700' },
  authSwitchRow: { flexDirection: 'row', justifyContent: 'center', alignItems: 'center', marginTop: 19 },
  authSecondaryActions: { flexDirection: 'row', justifyContent: 'space-between', marginTop: 16, paddingHorizontal: 4 },
  emailFallbackLink: { alignItems: 'center', marginTop: 13 },
  authSwitchLabel: { color: colors.muted, fontSize: 11 },
  authSwitchAction: { color: colors.accentText, fontSize: 11, fontWeight: '800' },
  authSecurityNote: { color: colors.subtle, fontSize: 9, lineHeight: 14, textAlign: 'center', marginTop: 19 },
  content: { paddingHorizontal: 20, paddingTop: 8, paddingBottom: 36 },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 25 },
  brand: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  brandMark: { width: 42, height: 42, borderRadius: 14, alignItems: 'center', justifyContent: 'center', backgroundColor: '#176B50' },
  brandMarkText: { color: '#FFFFFF', fontSize: 24, fontWeight: '700' },
  brandName: { color: colors.text, fontSize: 19, fontWeight: '800', letterSpacing: -0.5 },
  brandCaption: { color: colors.muted, fontSize: 9, fontWeight: '700', letterSpacing: 1.5, marginTop: 2 },
  headerActions: { flexDirection: 'row', alignItems: 'center', gap: 9 },
  themeToggle: { width: 38, height: 38, borderRadius: 13, backgroundColor: colors.surfaceMuted, alignItems: 'center', justifyContent: 'center' },
  themeToggleText: { color: colors.text, fontSize: 18, fontWeight: '700' },
  profileButton: { width: 40, height: 40, borderRadius: 20, backgroundColor: colors.surfaceMuted, alignItems: 'center', justifyContent: 'center' },
  profileImage: { width: 40, height: 40, borderRadius: 20 },
  profileInitial: { color: colors.accentText, fontSize: 16, fontWeight: '700' },
  greetingRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 17 },
  greeting: { color: colors.text, fontSize: 20, fontWeight: '800', letterSpacing: -0.5 },
  greetingSub: { color: colors.muted, fontSize: 12, marginTop: 5 },
  todayPill: { backgroundColor: colors.surfaceSoft, paddingHorizontal: 10, paddingVertical: 6, borderRadius: 8 },
  todayText: { color: colors.accentText, fontSize: 9, fontWeight: '800', letterSpacing: 1 },
  balanceCard: { backgroundColor: '#176B50', padding: 20, borderRadius: 22, shadowColor: '#173A2E', shadowOpacity: 0.12, shadowRadius: 14, shadowOffset: { width: 0, height: 8 }, elevation: 4 },
  balanceTop: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  cardEyebrow: { color: '#B9D8C6', fontSize: 10, fontWeight: '700', letterSpacing: 1.4 },
  balanceAmount: { color: '#FFFFFF', fontSize: 35, fontWeight: '800', marginTop: 7, letterSpacing: -1 },
  balanceIcon: { width: 42, height: 42, borderRadius: 14, alignItems: 'center', justifyContent: 'center', backgroundColor: '#2F8064' },
  balanceIconText: { color: '#FFFFFF', fontSize: 25, fontWeight: '600' },
  balanceDivider: { height: 1, backgroundColor: '#FFFFFF2B', marginVertical: 17 },
  balanceBottom: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  balanceFootnote: { flexDirection: 'row', alignItems: 'center', gap: 7 },
  liveDot: { width: 7, height: 7, borderRadius: 4, backgroundColor: '#92D2A9' },
  balanceFootnoteText: { color: '#E0F0E6', fontSize: 11, fontWeight: '600' },
  balanceHint: { color: '#B9D8C6', fontSize: 10 },
  quickEntryButton: { flexDirection: 'row', alignItems: 'center', backgroundColor: colors.surface, borderRadius: 17, padding: 12, marginTop: 13, borderWidth: 1, borderColor: colors.border, shadowColor: '#173A2E', shadowOpacity: 0.05, shadowRadius: 8, shadowOffset: { width: 0, height: 3 }, elevation: 1 },
  quickEntryIcon: { width: 42, height: 42, borderRadius: 14, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.surfaceSoft },
  quickEntryIconText: { fontSize: 20 },
  quickEntryCopy: { flex: 1, marginLeft: 12 },
  quickEntryTitle: { color: colors.textStrong, fontSize: 13, fontWeight: '800' },
  quickEntrySubtitle: { color: colors.subtle, fontSize: 10, marginTop: 3 },
  quickEntryArrow: { color: colors.accentText, fontSize: 20, fontWeight: '700', paddingHorizontal: 6 },
  actionRow: { flexDirection: 'row', justifyContent: 'space-between', marginTop: 22, marginBottom: 20 },
  disabledButton: { opacity: 0.65 },
  sectionHeading: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginTop: 25, marginBottom: 14 },
  sectionTitle: { color: colors.textStrong, fontSize: 18, fontWeight: '800', letterSpacing: -0.4 },
  sectionSubtitle: { color: colors.subtle, fontSize: 10, marginTop: 4 },
  addSmall: { paddingHorizontal: 12, paddingVertical: 8, borderRadius: 10, backgroundColor: colors.surfaceSoft },
  addSmallText: { color: colors.accentText, fontSize: 11, fontWeight: '700' },
  searchBox: { height: 45, borderRadius: 13, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface, flexDirection: 'row', alignItems: 'center', paddingHorizontal: 12 },
  searchIcon: { color: colors.muted, fontSize: 24, marginRight: 8, marginTop: -4 },
  searchInput: { flex: 1, color: colors.text, fontSize: 12, paddingVertical: 0 },
  clearSearch: { color: colors.muted, fontSize: 22, paddingHorizontal: 4 },
  filterRow: { flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 13, marginBottom: 10 },
  filterChip: { paddingHorizontal: 12, paddingVertical: 7, borderRadius: 9, backgroundColor: colors.surfaceMuted },
  filterChipActive: { backgroundColor: '#176B50' },
  filterText: { color: colors.muted, fontSize: 10, fontWeight: '600' },
  filterTextActive: { color: '#FFFFFF' },
  receiptCount: { color: colors.muted, fontSize: 9, marginLeft: 'auto' },
  customerList: { gap: 9 },
  customerCard: { minHeight: 72, flexDirection: 'row', alignItems: 'center', backgroundColor: colors.surface, borderRadius: 15, paddingHorizontal: 12, paddingVertical: 11, borderWidth: 1, borderColor: colors.border },
  avatar: { width: 42, height: 42, borderRadius: 15, alignItems: 'center', justifyContent: 'center' },
  avatarText: { color: dark ? '#26352B' : '#4B5049', fontSize: 12, fontWeight: '800' },
  customerInfo: { flex: 1, marginLeft: 11 },
  customerName: { color: colors.text, fontSize: 12, fontWeight: '700' },
  customerNote: { color: colors.subtle, fontSize: 9, marginTop: 5 },
  customerBalanceWrap: { alignItems: 'flex-end', marginRight: 7 },
  customerBalance: { color: colors.positive, fontSize: 12, fontWeight: '800' },
  settledBalance: { color: colors.subtle, fontSize: 10 },
  balanceLabel: { color: colors.subtle, fontSize: 8, marginTop: 4 },
  chevron: { color: colors.muted, fontSize: 21 },
  emptyState: { alignItems: 'center', paddingVertical: 30, backgroundColor: colors.surface, borderRadius: 15 },
  emptyTitle: { color: colors.text, fontSize: 13, fontWeight: '700' },
  emptySubtitle: { color: colors.subtle, fontSize: 10, marginTop: 6 },
  footer: { alignItems: 'center', paddingVertical: 24 },
  footerText: { color: colors.subtle, fontSize: 10 },
  modalBackdrop: { flex: 1, justifyContent: 'flex-end', backgroundColor: '#14251E88' },
  sheet: { backgroundColor: colors.surfaceRaised, borderTopLeftRadius: 26, borderTopRightRadius: 26, paddingHorizontal: 22, paddingTop: 11, paddingBottom: 28 },
  formSheet: { maxHeight: '92%' },
  formScroll: { maxHeight: '100%' },
  detailSheet: { maxHeight: '92%' },
  detailScroll: { maxHeight: '100%' },
  detailScrollContent: { paddingBottom: 8 },
  sheetHandle: { width: 38, height: 4, borderRadius: 2, backgroundColor: colors.border, alignSelf: 'center', marginBottom: 20 },
  sheetHeading: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 24 },
  sheetTitle: { color: colors.text, fontSize: 20, fontWeight: '800' },
  sheetSubtitle: { color: colors.muted, fontSize: 11, marginTop: 5 },
  quickModeRow: { flexDirection: 'row', gap: 9, marginBottom: 12 },
  quickModeButton: { flex: 1, minHeight: 43, borderRadius: 12, backgroundColor: colors.surfaceMuted, alignItems: 'center', justifyContent: 'center' },
  quickModeButtonActive: { backgroundColor: '#176B50' },
  quickModeText: { color: colors.muted, fontSize: 10, fontWeight: '700' },
  quickModeTextActive: { color: '#FFFFFF' },
  quickCustomerList: { maxHeight: 340 },
  quickCustomerRow: { flexDirection: 'row', alignItems: 'center', paddingVertical: 10, borderBottomWidth: 1, borderBottomColor: colors.border },
  quickCustomerInfo: { flex: 1, marginLeft: 11 },
  quickCustomerBalance: { color: colors.positive, fontSize: 11, fontWeight: '700', marginLeft: 8 },
  quickEmptyState: { alignItems: 'center', paddingVertical: 18 },
  quickAddCustomerButton: { paddingHorizontal: 20, height: 44, borderRadius: 13, backgroundColor: '#176B50', alignItems: 'center', justifyContent: 'center', marginTop: 17 },
  closeButton: { width: 33, height: 33, borderRadius: 12, backgroundColor: colors.surfaceMuted, alignItems: 'center', justifyContent: 'center' },
  closeText: { color: colors.body, fontSize: 23, lineHeight: 25 },
  profileAvatarEditor: { alignItems: 'center', marginBottom: 19 },
  profileAvatarImage: { width: 74, height: 74, borderRadius: 37 },
  profileAvatarFallback: { width: 74, height: 74, borderRadius: 37, backgroundColor: colors.surfaceSoft, alignItems: 'center', justifyContent: 'center' },
  profileAvatarFallbackText: { color: colors.accentText, fontSize: 24, fontWeight: '800' },
  profilePhotoAction: { color: colors.accentText, fontSize: 11, fontWeight: '700', marginTop: 9 },
  profileAccountBox: { minHeight: 45, justifyContent: 'center', borderRadius: 12, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surfaceMuted, paddingHorizontal: 13 },
  profileAccountValue: { color: colors.body, fontSize: 12 },
  profileHelpText: { color: colors.subtle, fontSize: 9, lineHeight: 14, marginTop: 7, marginBottom: 11 },
  profileSignOutButton: { alignItems: 'center', paddingVertical: 13 },
  profileSignOutText: { color: colors.danger, fontSize: 11, fontWeight: '700' },
  inputLabel: { color: colors.muted, fontSize: 9, fontWeight: '800', letterSpacing: 1.1, marginBottom: 8, marginTop: 3 },
  formInput: { height: 49, borderRadius: 12, borderWidth: 1, borderColor: colors.inputBorder, backgroundColor: colors.surface, paddingHorizontal: 13, color: colors.text, fontSize: 13, marginBottom: 17 },
  multilineInput: { height: 92, textAlignVertical: 'top', paddingTop: 12 },
  reminderChoiceRow: { flexDirection: 'row', gap: 7, marginBottom: 13 },
  reminderChoice: { flex: 1, minHeight: 38, paddingHorizontal: 5, borderRadius: 10, borderWidth: 1, borderColor: colors.border, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.surface },
  reminderChoiceActive: { backgroundColor: '#176B50', borderColor: '#176B50' },
  reminderChoiceText: { color: colors.muted, fontSize: 9, fontWeight: '700', textAlign: 'center' },
  reminderChoiceTextActive: { color: '#FFFFFF' },
  optInRow: { flexDirection: 'row', alignItems: 'center', marginBottom: 15 },
  optInCheck: { width: 18, height: 18, borderRadius: 5, borderWidth: 1, borderColor: colors.inputBorder, alignItems: 'center', justifyContent: 'center', marginRight: 9 },
  optInCheckActive: { backgroundColor: '#176B50', borderColor: '#176B50' },
  optInCheckMark: { color: '#FFFFFF', fontSize: 12, fontWeight: '800' },
  optInLabel: { flex: 1, color: colors.body, fontSize: 10, lineHeight: 15 },
  messageLabelRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  aiDraftButton: { minHeight: 30, justifyContent: 'center', paddingHorizontal: 10, borderRadius: 9, backgroundColor: colors.surfaceSoft, marginBottom: 8 },
  aiDraftText: { color: colors.accentText, fontSize: 9, fontWeight: '700' },
  aiPrivacyNote: { color: colors.subtle, fontSize: 9, lineHeight: 13, marginTop: -4, marginBottom: 14 },
  saveButton: { height: 51, borderRadius: 14, backgroundColor: '#176B50', alignItems: 'center', justifyContent: 'center', marginTop: 4 },
  saveButtonText: { color: '#FFFFFF', fontSize: 13, fontWeight: '700' },
  contactHero: { alignItems: 'center', paddingVertical: 6 },
  contactAvatar: { width: 66, height: 66, borderRadius: 23, alignItems: 'center', justifyContent: 'center', marginBottom: 13 },
  contactAvatarText: { color: dark ? '#26352B' : '#485248', fontSize: 19, fontWeight: '800' },
  contactPhone: { color: colors.muted, fontSize: 12, marginTop: 6 },
  contactDue: { color: colors.positive, fontSize: 12, fontWeight: '700', marginTop: 13 },
  contactActions: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between', gap: 10, marginTop: 24 },
  contactAction: { width: '30%', alignItems: 'center', justifyContent: 'center', gap: 8, height: 72, borderRadius: 15, backgroundColor: colors.surfaceSoft },
  contactActionIcon: { color: colors.positive, fontSize: 20 },
  contactActionLabel: { color: colors.body, fontSize: 11, fontWeight: '700' },
  reminderStatusText: { color: colors.muted, fontSize: 10, lineHeight: 15, textAlign: 'center', marginTop: 7 },
  contactReminderActions: { flexDirection: 'row', gap: 9, marginTop: 13 },
  reminderSendButton: { flex: 1, minHeight: 42, borderRadius: 12, backgroundColor: colors.surfaceSoft, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 8 },
  reminderSendText: { color: colors.accentText, fontSize: 10, fontWeight: '700', textAlign: 'center' },
  editCustomerButton: { alignItems: 'center', paddingVertical: 11, marginTop: 5 },
  editCustomerText: { color: colors.accentText, fontSize: 11, fontWeight: '700' },
  historySection: { marginTop: 12, borderTopWidth: 1, borderTopColor: colors.border, paddingTop: 12 },
  historyTitle: { color: colors.textStrong, fontSize: 13, fontWeight: '800', marginBottom: 5 },
  historyRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingVertical: 9, borderBottomWidth: 1, borderBottomColor: colors.border },
  historyCopy: { flex: 1, paddingRight: 10 },
  historyLabel: { color: colors.body, fontSize: 10, fontWeight: '600' },
  historyDate: { color: colors.subtle, fontSize: 9, lineHeight: 14, marginTop: 3 },
  historyAmount: { color: colors.positive, fontSize: 11, fontWeight: '800' },
  deleteCustomerButton: { alignItems: 'center', marginTop: 16 },
  deleteCustomerText: { color: colors.danger, fontSize: 11, fontWeight: '700' },
  closeSheetButton: { height: 47, borderRadius: 13, backgroundColor: '#176B50', alignItems: 'center', justifyContent: 'center', marginTop: 18 },
  closeSheetText: { color: '#FFFFFF', fontSize: 12, fontWeight: '700' },
  });
}

export default function App() {
  return (
    <SafeAreaProvider>
      <AppContent />
    </SafeAreaProvider>
  );
}
