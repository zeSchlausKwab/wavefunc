import 'dart:convert';

import 'package:flutter/foundation.dart';

import '../../domain/models/social.dart';
import '../services/amber_signer_service.dart';
import '../services/preferences_service.dart';
import '../services/secure_auth_storage.dart';
import '../services/wavefunc_backend.dart';

/// Coordinates multi-account Nostr sessions (local nsec, NIP-46 Bunker / QR,
/// NIP-55 Amber), encrypted Keystore/Keychain vault persistence, and transparent
/// external Amber signing.
class AuthRepository {
  AuthRepository({
    required this._backend,
    required this._storage,
    required this._amber,
    required this._preferences,
  });

  final WavefuncBackend _backend;
  final SecureAuthStorage _storage;
  final AmberSignerService _amber;
  final PreferencesService _preferences;

  AccountSession? _session;
  List<StoredAuthCredentials> _savedAccounts = const [];
  NwcWalletStatus _nwcStatus = const NwcWalletStatus();

  AccountSession? get session => _session;
  List<StoredAuthCredentials> get savedAccounts => _savedAccounts;
  NwcWalletStatus get nwcStatus => _nwcStatus;
  bool get supportsSigning => _backend.supportsSigning;
  bool get nip38StatusEnabled => _preferences.nip38StatusEnabled;
  bool get hasCompletedOnboarding => _preferences.hasCompletedOnboarding;

  Future<void> setNip38StatusEnabled(bool enabled) =>
      _preferences.setNip38StatusEnabled(enabled);

  Future<void> setOnboardingCompleted(bool completed) =>
      _preferences.setOnboardingCompleted(completed);

  bool isNip60EnabledForAccount(String pubkey) =>
      _preferences.isNip60EnabledForAccount(pubkey);

  Future<void> setNip60EnabledForAccount(String pubkey, bool enabled) =>
      _preferences.setNip60EnabledForAccount(pubkey, enabled);

  Future<bool> isAmberAvailable() => _amber.isAvailable();

  /// Restore previously active Nostr session and list of saved accounts.
  ///
  /// Activates local nsec, Android Amber, and NIP-46 Bunker sessions locally
  /// without blocking cold startup on network profile fetches or remote-signer
  /// RPCs. Profile metadata refreshes asynchronously once relays are online.
  Future<AccountSession?> restoreSession() async {
    var vault = await _storage.readVault();
    var active = vault.activeAccount;

    // Fallback for non-secret Android NIP-55 Amber sessions if Keystore read
    // transiently returns empty on cold boot.
    if (active == null && vault.accounts.isEmpty) {
      final fallback = _readAmberFallbackCredentials();
      if (fallback != null) {
        active = fallback;
        vault = StoredSessionVault(
          activePubkey: fallback.pubkey,
          accounts: [fallback],
        );
      }
    }

    _savedAccounts = vault.accounts;
    if (!_backend.supportsSigning) return null;
    if (active == null) return null;

    try {
      return await _activateCredentials(active, fastRestore: true);
    } catch (e) {
      debugPrint('[WaveFunc] AuthRepository.restoreSession failed: $e');
      return null;
    }
  }

  /// Refresh the active account's `kind 0` profile in the background and update
  /// its cached label/avatar in the persisted vault.
  Future<AccountSession?> refreshActiveProfile() async {
    final active = _session;
    if (active == null || !_backend.supportsSigning) return null;
    try {
      final profile = await _backend.fetchUserProfile(active.pubkey);
      final hasDetails = (profile.name?.trim().isNotEmpty ?? false) ||
          (profile.displayName?.trim().isNotEmpty ?? false) ||
          (profile.picture?.trim().isNotEmpty ?? false) ||
          (profile.about?.trim().isNotEmpty ?? false) ||
          (profile.nip05?.trim().isNotEmpty ?? false) ||
          (profile.lud16?.trim().isNotEmpty ?? false);
      if (!hasDetails) return active;

      final updated = AccountSession(
        pubkey: active.pubkey,
        npub: active.npub,
        signerKind: active.signerKind,
        profile: profile,
        amberPackage: active.amberPackage,
      );
      if (_session?.pubkey != active.pubkey) return _session;
      _session = updated;

      try {
        final vault = await _storage.readVault();
        final match =
            vault.accounts.where((a) => a.pubkey == updated.pubkey).firstOrNull;
        if (match != null) {
          final updatedCreds = StoredAuthCredentials(
            pubkey: match.pubkey,
            npub: match.npub,
            mode: match.mode,
            label: updated.displayName,
            picture: updated.profile?.picture ?? match.picture,
            nsec: match.nsec,
            bunkerUri: match.bunkerUri,
            bunkerAppNsec: match.bunkerAppNsec,
            amberPackage: match.amberPackage,
          );
          final nextVault = await _storage.upsertAndActivate(updatedCreds);
          _savedAccounts = nextVault.accounts;
          if (match.mode == StoredAuthMode.amber) {
            await _saveAmberFallbackCredentials(updatedCreds);
          }
        }
      } catch (e) {
        debugPrint('[WaveFunc] Could not cache refreshed profile: $e');
      }
      return _session;
    } catch (_) {
      return active;
    }
  }

  StoredAuthCredentials? _readAmberFallbackCredentials() {
    final raw = _preferences.amberFallbackSession;
    if (raw == null) return null;
    final pubkey = raw['pubkey'] as String?;
    final npub = raw['npub'] as String?;
    if (pubkey == null || pubkey.isEmpty || npub == null || npub.isEmpty) {
      return null;
    }
    return StoredAuthCredentials(
      pubkey: pubkey,
      npub: npub,
      mode: StoredAuthMode.amber,
      label: raw['label'] as String?,
      picture: raw['picture'] as String?,
      amberPackage: raw['amberPackage'] as String?,
    );
  }

  Future<void> _saveAmberFallbackCredentials(
    StoredAuthCredentials creds,
  ) async {
    await _preferences.setAmberFallbackSession({
      'pubkey': creds.pubkey,
      'npub': creds.npub,
      'label': creds.label,
      'picture': creds.picture,
      'amberPackage': creds.amberPackage,
    });
  }

  AccountSession _mergeCachedProfile(
    AccountSession session,
    StoredAuthCredentials creds,
  ) {
    if (session.profile != null) return session;
    final cachedName = creds.label?.trim();
    final cachedPicture = creds.picture?.trim();
    if ((cachedName == null || cachedName.isEmpty) &&
        (cachedPicture == null || cachedPicture.isEmpty)) {
      return session;
    }
    return AccountSession(
      pubkey: session.pubkey,
      npub: session.npub,
      signerKind: session.signerKind,
      amberPackage: session.amberPackage,
      profile: NostrProfile(
        pubkey: session.pubkey,
        npub: session.npub,
        displayName: cachedName,
        picture: cachedPicture,
      ),
    );
  }

  Future<void> _persistActivatedCredentials(
    StoredAuthCredentials creds, {
    required bool fastRestore,
  }) async {
    try {
      final vault = await _storage.upsertAndActivate(creds);
      _savedAccounts = vault.accounts;
    } catch (e) {
      if (!fastRestore) rethrow;
      debugPrint('[WaveFunc] Vault update skipped during fast restore: $e');
    }
    if (creds.mode == StoredAuthMode.amber) {
      await _saveAmberFallbackCredentials(creds);
    } else {
      await _preferences.setAmberFallbackSession(null);
    }
  }

  Future<AccountSession> _activateCredentials(
    StoredAuthCredentials creds, {
    bool fastRestore = false,
  }) async {
    switch (creds.mode) {
      case StoredAuthMode.localKey:
        final base = await _backend.loginWithNsec(
          creds.nsec!,
          fetchProfile: !fastRestore,
        );
        final session = _mergeCachedProfile(base, creds);
        await _persistActivatedCredentials(
          StoredAuthCredentials(
            pubkey: session.pubkey,
            npub: session.npub,
            mode: StoredAuthMode.localKey,
            label: session.displayName,
            picture: session.profile?.picture ?? creds.picture,
            nsec: creds.nsec,
          ),
          fastRestore: fastRestore,
        );
        _session = session;
        return session;

      case StoredAuthMode.bunker:
        final hasSavedIdentity = !creds.pubkey.startsWith('legacy-') &&
            creds.bunkerAppNsec != null &&
            creds.bunkerAppNsec!.trim().isNotEmpty;
        final res = await _backend.loginWithBunker(
          creds.bunkerUri!,
          appNsec: creds.bunkerAppNsec,
          knownPubkey: hasSavedIdentity ? creds.pubkey : null,
          fetchProfile: !fastRestore,
        );
        final session = _mergeCachedProfile(res.session, creds);
        await _persistActivatedCredentials(
          StoredAuthCredentials(
            pubkey: session.pubkey,
            npub: session.npub,
            mode: StoredAuthMode.bunker,
            label: session.displayName,
            picture: session.profile?.picture ?? creds.picture,
            bunkerUri: res.bunkerUri,
            bunkerAppNsec: res.appNsec,
          ),
          fastRestore: fastRestore,
        );
        _session = session;
        return session;

      case StoredAuthMode.amber:
        final base = await _backend.loginWithAmber(
          creds.pubkey,
          fetchProfile: !fastRestore,
        );
        final session = _mergeCachedProfile(
          AccountSession(
            pubkey: base.pubkey,
            npub: base.npub,
            signerKind: base.signerKind,
            profile: base.profile,
            amberPackage: creds.amberPackage,
          ),
          creds,
        );
        await _persistActivatedCredentials(
          StoredAuthCredentials(
            pubkey: session.pubkey,
            npub: session.npub,
            mode: StoredAuthMode.amber,
            label: session.displayName,
            picture: session.profile?.picture ?? creds.picture,
            amberPackage: creds.amberPackage,
          ),
          fastRestore: fastRestore,
        );
        _session = session;
        return session;
    }
  }

  Future<GeneratedAccount> generateAccount() => _backend.generateAccount();

  Future<AccountSession?> publishProfile({
    String? name,
    String? about,
    String? picture,
    String? lud16,
  }) async {
    await completeAction(
      (backend) => backend.publishProfile(
        name: name,
        about: about,
        picture: picture,
        lud16: lud16,
      ),
    );
    final updated = await _backend.currentAccount();
    if (updated != null) {
      _session = AccountSession(
        pubkey: updated.pubkey,
        npub: updated.npub,
        signerKind: updated.signerKind,
        profile: updated.profile,
        amberPackage: _session?.amberPackage,
      );
      // Update cached display label in encrypted vault too.
      final vault = await _storage.readVault();
      final match =
          vault.accounts.where((a) => a.pubkey == updated.pubkey).firstOrNull;
      if (match != null) {
        final nextVault = await _storage.upsertAndActivate(
          StoredAuthCredentials(
            pubkey: match.pubkey,
            npub: match.npub,
            mode: match.mode,
            label: _session!.displayName,
            picture: _session!.profile?.picture ?? match.picture,
            nsec: match.nsec,
            bunkerUri: match.bunkerUri,
            bunkerAppNsec: match.bunkerAppNsec,
            amberPackage: match.amberPackage,
          ),
        );
        _savedAccounts = nextVault.accounts;
      }
    }
    return _session;
  }

  Future<AccountSession> loginWithNsec(String secret) async {
    final trimmed = secret.trim();
    final session = await _backend.loginWithNsec(trimmed);
    final creds = StoredAuthCredentials(
      pubkey: session.pubkey,
      npub: session.npub,
      mode: StoredAuthMode.localKey,
      label: session.displayName,
      picture: session.profile?.picture,
      nsec: trimmed,
    );
    await _persistActivatedCredentials(creds, fastRestore: false);
    _session = session;
    return session;
  }

  Future<AccountSession> loginWithBunker(String bunkerUri) async {
    final res = await _backend.loginWithBunker(bunkerUri.trim());
    final creds = StoredAuthCredentials(
      pubkey: res.session.pubkey,
      npub: res.session.npub,
      mode: StoredAuthMode.bunker,
      label: res.session.displayName,
      picture: res.session.profile?.picture,
      bunkerUri: res.bunkerUri,
      bunkerAppNsec: res.appNsec,
    );
    await _persistActivatedCredentials(creds, fastRestore: false);
    _session = res.session;
    return res.session;
  }

  Future<NostrConnectChallenge> startNostrConnect({
    String? relayUrl,
    String? clientName,
  }) =>
      _backend.startNostrConnectSession(
        relayUrl: relayUrl,
        clientName: clientName,
      );

  Future<AccountSession> awaitNostrConnect(String sessionId) async {
    final res = await _backend.awaitNostrConnectSession(sessionId);
    final creds = StoredAuthCredentials(
      pubkey: res.session.pubkey,
      npub: res.session.npub,
      mode: StoredAuthMode.bunker,
      label: res.session.displayName,
      picture: res.session.profile?.picture,
      bunkerUri: res.bunkerUri,
      bunkerAppNsec: res.appNsec,
    );
    await _persistActivatedCredentials(creds, fastRestore: false);
    _session = res.session;
    return res.session;
  }

  Future<void> cancelNostrConnect(String sessionId) =>
      _backend.cancelNostrConnectSession(sessionId);

  Future<AccountSession> loginWithAmber() async {
    final amberKey = await _amber.getPublicKey();
    final base = await _backend.loginWithAmber(amberKey.pubkey);
    final session = AccountSession(
      pubkey: base.pubkey,
      npub: base.npub,
      signerKind: base.signerKind,
      profile: base.profile,
      amberPackage: amberKey.signerPackage,
    );
    final creds = StoredAuthCredentials(
      pubkey: session.pubkey,
      npub: session.npub,
      mode: StoredAuthMode.amber,
      label: session.displayName,
      picture: session.profile?.picture,
      amberPackage: amberKey.signerPackage,
    );
    await _persistActivatedCredentials(creds, fastRestore: false);
    _session = session;
    return session;
  }

  Future<AccountSession> switchAccount(String pubkey) async {
    final vault = await _storage.readVault();
    final target = vault.accounts.firstWhere(
      (a) => a.pubkey == pubkey,
      orElse: () => throw StateError('Saved account not found.'),
    );
    return _activateCredentials(target, fastRestore: true);
  }

  Future<AccountSession?> removeAccount(String pubkey) async {
    final wasActive = _session?.pubkey == pubkey;
    final vault = await _storage.removeAccount(pubkey);
    _savedAccounts = vault.accounts;
    if (_preferences.amberFallbackSession?['pubkey'] == pubkey) {
      await _preferences.setAmberFallbackSession(null);
    }

    if (!wasActive) return _session;
    await _backend.logoutAccount();
    _session = null;
    final next = vault.activeAccount;
    if (next != null) {
      return _activateCredentials(next, fastRestore: true);
    }
    return null;
  }

  Future<void> logout() async {
    await _backend.logoutAccount();
    final vault = await _storage.setActivePubkey(null);
    await _preferences.setAmberFallbackSession(null);
    _savedAccounts = vault.accounts;
    _session = null;
  }

  Future<ActionOutcome> completeAction(
    Future<ActionOutcome> Function(WavefuncBackend backend) operation, {
    String? expectedAuthor,
  }) async {
    if (expectedAuthor != null && _session?.pubkey != expectedAuthor) {
      throw StateError('Account changed during song update.');
    }
    final outcome = await operation(_backend);
    if (outcome.published) return outcome;

    final unsignedJson = outcome.unsignedEventJson;
    if (unsignedJson == null || unsignedJson.isEmpty) {
      throw StateError('Signer did not publish or return an unsigned event.');
    }

    if (expectedAuthor != null) _requireEventAuthor(unsignedJson, expectedAuthor);
    final signedJson = await _amber.signEvent(
      unsignedEventJson: unsignedJson,
      currentUser: expectedAuthor ?? _session?.pubkey,
      signerPackage: _session?.amberPackage,
    );
    if (expectedAuthor != null) _requireEventAuthor(signedJson, expectedAuthor);
    final published = await _backend.publishSignedEvent(signedJson);
    if (!published.published) {
      throw StateError('No relay confirmed publication.');
    }
    return ActionOutcome(
      published: true,
      eventId: published.eventId,
      targetAddress: outcome.targetAddress ?? published.targetAddress,
    );
  }

  // ── NWC (NIP-47) Wallet & NIP-57 Lightning Zaps ───────────────────────────

  Future<NwcWalletStatus> restoreNwc() async {
    if (!_backend.supportsSigning) return const NwcWalletStatus();
    final savedUri = await _storage.readNwcUri();
    if (savedUri == null || savedUri.isEmpty) {
      _nwcStatus = const NwcWalletStatus();
      return _nwcStatus;
    }
    try {
      _nwcStatus = await _backend.connectNwc(savedUri);
    } catch (_) {
      _nwcStatus = const NwcWalletStatus();
    }
    return _nwcStatus;
  }

  Future<NwcWalletStatus> connectNwc(String nwcUri) async {
    final trimmed = nwcUri.trim();
    final status = await _backend.connectNwc(trimmed);
    await _storage.saveNwcUri(trimmed);
    _nwcStatus = status;
    return status;
  }

  Future<void> disconnectNwc() async {
    await _backend.disconnectNwc();
    await _storage.saveNwcUri(null);
    _nwcStatus = const NwcWalletStatus();
  }

  Future<NwcWalletStatus> refreshNwcBalance() async {
    _nwcStatus = await _backend.refreshNwcBalance();
    return _nwcStatus;
  }

  Future<ZapInvoiceResult> prepareStationZap({
    required String stationEventId,
    required String stationPubkey,
    required String stationAddress,
    required int amountSats,
    String? comment,
  }) async {
    final first = await _backend.prepareStationZap(
      stationEventId: stationEventId,
      stationPubkey: stationPubkey,
      stationAddress: stationAddress,
      amountSats: amountSats,
      comment: comment,
    );
    if (first.bolt11 != null && first.bolt11!.isNotEmpty) {
      return first;
    }

    final unsignedZap = first.unsignedZapRequestJson;
    if (unsignedZap == null || unsignedZap.isEmpty) {
      throw StateError('Unable to prepare Lightning invoice.');
    }

    // Transparently sign NIP-57 kind 9734 via Android NIP-55 Amber.
    final signedZap = await _amber.signEvent(
      unsignedEventJson: unsignedZap,
      currentUser: _session?.pubkey,
      signerPackage: _session?.amberPackage,
    );
    return _backend.completeStationZapWithSignedRequest(
      callbackUrl: first.callbackUrl,
      amountSats: amountSats,
      comment: comment,
      signedZapRequestJson: signedZap,
      recipientLud16: first.recipientLud16,
    );
  }

  Future<ZapPaymentResult> payInvoiceNwc({
    required String bolt11,
    required int amountSats,
  }) async {
    final result = await _backend.payInvoiceNwc(
      bolt11: bolt11,
      amountSats: amountSats,
    );
    _nwcStatus = await _backend.getNwcStatus();
    return result;
  }

  Future<bool> checkStationZapReceipt({
    required String stationEventId,
    required String stationAddress,
    required String bolt11,
    required int sinceUnix,
  }) async {
    try {
      return await _backend.checkStationZapReceipt(
        stationEventId: stationEventId,
        stationAddress: stationAddress,
        bolt11: bolt11,
        sinceUnix: sinceUnix,
      );
    } catch (_) {
      return false;
    }
  }

  // ── Embedded Cashu Ecash Wallet (CDK) & NIP-61 Nutzaps ────────────────────

  CashuWalletStatus _cashuStatus = const CashuWalletStatus();
  CashuWalletStatus get cashuStatus => _cashuStatus;

  /// Open (or create) the on-device Cashu wallet at [dbDir] using a securely
  /// persisted random seed from the platform keystore.
  Future<CashuWalletStatus> restoreCashu(String dbDir) async {
    if (!_backend.supportsSigning) return const CashuWalletStatus();
    try {
      final seed = await _storage.readOrCreateCashuSeed();
      final mints = await _storage.readCashuMints();
      _cashuStatus = await _backend.initCashuWallet(
        dbDir: dbDir,
        seedMaterial: seed,
        mints: mints,
      );
    } catch (_) {
      _cashuStatus = const CashuWalletStatus();
    }
    return _cashuStatus;
  }

  Future<void> closeCashuWallet() async {
    try {
      await _backend.closeCashuWallet();
    } catch (_) {}
    _cashuStatus = const CashuWalletStatus();
  }

  /// Sync NIP-60 wallet metadata (`kind 17375`) and encrypted proofs (`kind 7375`)
  /// from Nostr relays, decrypting via NIP-44 (LocalKey, NIP-46 Bunker, or Android Amber).
  Future<CashuWalletStatus> syncNip60Wallet() async {
    final active = _session;
    if (active == null) {
      throw StateError('Sign in to sync your NIP-60 wallet.');
    }

    if (active.signerKind == SignerKind.amber) {
      final raw = await _backend.fetchNip60RawEvents();
      String? walletPlain;
      if (raw.walletEventContent != null && raw.walletEventContent!.isNotEmpty) {
        try {
          walletPlain = await _amber.nip44Decrypt(
            ciphertext: raw.walletEventContent!,
            pubkey: active.pubkey,
            currentUser: active.pubkey,
            signerPackage: active.amberPackage,
          );
        } catch (_) {}
      }

      final decryptedTokens = <Nip60DecryptedTokenEvent>[];
      for (final tok in raw.tokenEvents) {
        try {
          final plain = await _amber.nip44Decrypt(
            ciphertext: tok.content,
            pubkey: active.pubkey,
            currentUser: active.pubkey,
            signerPackage: active.amberPackage,
          );
          decryptedTokens.add(Nip60DecryptedTokenEvent(id: tok.id, plaintext: plain));
        } catch (_) {
          // Skip unreadable or rejected individual token events.
        }
      }

      _cashuStatus = await _backend.applyDecryptedNip60Events(
        walletContentPlain: walletPlain,
        decryptedTokens: decryptedTokens,
        deletedIds: raw.deletedIds,
        discoveredMints: raw.discoveredMints,
        walletRelays: raw.walletRelays,
      );
    } else {
      _cashuStatus = await _backend.syncNip60Wallet();
    }

    if (_cashuStatus.mints.isNotEmpty) {
      await _storage.saveCashuMints(
        _cashuStatus.mints.map((m) => m.mintUrl).toList(),
      );
    }
    return _cashuStatus;
  }

  Future<CashuWalletStatus> refreshCashu() async {
    _cashuStatus = await _backend.getCashuStatus();
    return _cashuStatus;
  }

  Future<CashuWalletStatus> addCashuMint(String mintUrl) async {
    _cashuStatus = await _backend.addCashuMint(mintUrl.trim());
    await _storage.saveCashuMints(
      _cashuStatus.mints.map((m) => m.mintUrl).toList(),
    );
    return _cashuStatus;
  }

  Future<CashuMintQuoteInfo> createCashuMintQuote({
    required String mintUrl,
    required int amountSats,
  }) =>
      _backend.createCashuMintQuote(mintUrl: mintUrl, amountSats: amountSats);

  Future<CashuWalletStatus> claimCashuMintQuote({
    required String mintUrl,
    required String quoteId,
  }) async {
    _cashuStatus = await _backend.claimCashuMintQuote(
      mintUrl: mintUrl,
      quoteId: quoteId,
    );
    return _cashuStatus;
  }

  Future<CashuReceiveResult> receiveCashuToken(String token) async {
    final res = await _backend.receiveCashuToken(token.trim());
    _cashuStatus = res.status;
    await _storage.saveCashuMints(
      _cashuStatus.mints.map((m) => m.mintUrl).toList(),
    );
    return res;
  }

  Future<CashuSendResult> sendCashuToken({
    String? mintUrl,
    required int amountSats,
    String? memo,
  }) async {
    final res = await _backend.sendCashuToken(
      mintUrl: mintUrl,
      amountSats: amountSats,
      memo: memo,
    );
    _cashuStatus = res.status;
    return res;
  }

  Future<ZapPaymentResult> payInvoiceCashu({
    String? mintUrl,
    required String bolt11,
    required int amountSats,
  }) async {
    final res = await _backend.payInvoiceCashu(
      mintUrl: mintUrl,
      bolt11: bolt11,
      amountSats: amountSats,
    );
    _cashuStatus = await _backend.getCashuStatus();
    return res;
  }

  Future<RecipientNutzapInfo?> fetchRecipientNutzapInfo(String pubkeyHex) async {
    try {
      return await _backend.fetchRecipientNutzapInfo(pubkeyHex);
    } catch (_) {
      return null;
    }
  }

  Future<List<int>> pendingStationNutzapAmounts(String stationAddress) =>
      _backend.pendingStationNutzapAmounts(stationAddress);

  /// Send a P2PK-locked NIP-61 nutzap; signs via Amber transparently when needed.
  Future<ActionOutcome> sendStationNutzap({
    required String stationEventId,
    required String stationPubkey,
    required String stationAddress,
    required int amountSats,
    String? comment,
    bool retryOnly = false,
  }) async {
    final outcome = await completeAction(
      (backend) => backend.sendStationNutzap(
        stationEventId: stationEventId,
        stationPubkey: stationPubkey,
        stationAddress: stationAddress,
        amountSats: amountSats,
        comment: comment,
        retryOnly: retryOnly,
      ),
    );
    _cashuStatus = await _backend.getCashuStatus();
    return outcome;
  }

  void _requireEventAuthor(String json, String expectedAuthor) {
    if (_session?.pubkey != expectedAuthor || jsonDecode(json)['pubkey'] != expectedAuthor) {
      throw StateError('The signer account changed during this action.');
    }
  }

  /// Sign a BUD-02 Blossom upload auth event (`kind 24242`) without publishing to relays.
  /// Transparently delegates to Android NIP-55 Amber when signed in with Amber.
  Future<String> signBlossomUploadAuth({
    required String sha256,
    required String blossomUrl,
    required String format,
  }) async {
    final session = _session;
    if (session == null) throw StateError('Sign in to authorize a backup.');
    final res = await _backend.signBlossomUploadAuth(
      sha256: sha256,
      blossomUrl: blossomUrl,
      format: format,
    );
    if (res.signedEventJson != null && res.signedEventJson!.isNotEmpty) {
      _requireEventAuthor(res.signedEventJson!, session.pubkey);
      return res.signedEventJson!;
    }
    final unsigned = res.unsignedEventJson;
    if (unsigned == null || unsigned.isEmpty) {
      throw StateError('Signer did not return Blossom upload authorization.');
    }
    _requireEventAuthor(unsigned, session.pubkey);
    final signed = await _amber.signEvent(
      unsignedEventJson: unsigned,
      currentUser: session.pubkey,
      signerPackage: session.amberPackage,
    );
    _requireEventAuthor(signed, session.pubkey);
    return signed;
  }
}
