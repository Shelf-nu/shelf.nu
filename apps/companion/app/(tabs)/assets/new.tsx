/**
 * Create-asset screen.
 *
 * Renders the form for creating a new asset (title, description, optional
 * image, category, location, and category-scoped custom fields). The custom
 * field definitions are fetched on mount and whenever the category changes;
 * required fields are enforced client-side BEFORE submit so the user sees
 * a clear, immediate message instead of a 400 round-trip. The server enforces
 * the same contract — the client check is purely a UX improvement, but a
 * critical one: if the custom-fields fetch fails the screen surfaces the
 * error and blocks submission rather than silently skipping the guard.
 *
 * @see {@link file://../../../hooks/use-edit-asset-form.ts} for the parallel
 *   pattern used on the edit screen.
 */

import { useState, useEffect, useCallback, useRef, useMemo } from "react";
import {
  View,
  Text,
  TextInput,
  TouchableOpacity,
  StyleSheet,
  ScrollView,
  ActivityIndicator,
  Alert,
  KeyboardAvoidingView,
  Platform,
  ActionSheetIOS,
} from "react-native";
import { Image } from "expo-image";
import { useRouter, useLocalSearchParams } from "expo-router";
import * as Haptics from "expo-haptics";
import { Ionicons } from "@expo/vector-icons";
import {
  api,
  type Category,
  type Location,
  type Tag,
  type MobileCustomFieldDefinition,
} from "@/lib/api";
import { ValuationField } from "@/components/asset-edit/valuation-field";
import { valuationFromInput } from "@/lib/asset-valuation";
import { useAllLocations } from "@/hooks/use-all-locations";
import {
  DROPDOWN_MAX_HEIGHT,
  incompleteListNotice,
  moreRowsHint,
  searchRows,
  visibleRows,
} from "@/lib/visible-rows";
import { IncompleteListNotice } from "@/components/asset-edit/incomplete-list-notice";
import { useOrg } from "@/lib/org-context";
import { fontSize, spacing, borderRadius } from "@/lib/constants";
import { useTheme } from "@/lib/theme-context";
import { createStyles } from "@/lib/create-styles";
import { labelForRequired } from "@/lib/a11y";
import { useDiscardGuard } from "@/hooks/use-discard-guard";
import { CustomFieldInput } from "@/components/asset-edit/custom-field-input";
import { TagPickerField } from "@/components/asset-edit/tag-picker-field";
import { CharacterCount } from "@/components/shared/character-count";
import { LinkedText } from "@/components/links/linked-text";
import {
  ASSET_DESCRIPTION_MAX_LENGTH,
  ASSET_DESCRIPTION_TOO_LONG_MESSAGE,
  countCharacters,
  isAssetDescriptionTooLong,
} from "@/lib/asset-description";
import { describePickerFailure, openPicker } from "@/lib/picker-failure";
import { reportPickerFailure } from "@/lib/sentry";

// expo-image-picker requires native module — lazy-loaded to avoid crash
// if the dev client hasn't been rebuilt yet
let ImagePicker: typeof import("expo-image-picker") | null = null;
try {
  // why: dynamic require so dev clients without the native module rebuilt fall back
  // gracefully instead of crashing at JS evaluation time
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  ImagePicker = require("expo-image-picker");
} catch {
  console.warn(
    "[CreateAsset] expo-image-picker native module not available. Rebuild dev client."
  );
}

export default function CreateAssetScreen() {
  const router = useRouter();
  const { qrId: qrIdParam } = useLocalSearchParams<{ qrId?: string }>();
  // A scanned QR links only ONE asset: the server ignores a qrId that is
  // already claimed. Held as state so "Create Another" can drop it — the next
  // asset is not linked, and the banner must stop saying it will be.
  const [qrId, setQrId] = useState(qrIdParam);
  const { currentOrg } = useOrg();
  const { colors } = useTheme();
  const styles = useStyles();

  // ── Form state ──────────────────────────────────
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  // Held as the raw string the field produces, not a number: an empty box
  // means "not set", which is different from a deliberate 0.
  const [valuation, setValuation] = useState("");
  const [selectedCategory, setSelectedCategory] = useState<Category | null>(
    null
  );
  const [selectedLocation, setSelectedLocation] = useState<Location | null>(
    null
  );
  // Tags are multi-select (an asset can carry several), unlike category/location.
  const [selectedTags, setSelectedTags] = useState<Tag[]>([]);
  const [isSubmitting, setIsSubmitting] = useState(false);

  // ── Image state ───────────────────────────────
  const [imageUri, setImageUri] = useState<string | null>(null);
  const [imageMimeType, setImageMimeType] = useState("image/jpeg");

  // ── Picker data ─────────────────────────────────
  const [categories, setCategories] = useState<Category[]>([]);
  const [tags, setTags] = useState<Tag[]>([]);
  const [isCategoriesLoading, setIsCategoriesLoading] = useState(false);
  const [isTagsLoading, setIsTagsLoading] = useState(false);
  // Server-computed from GET /api/mobile/tags: whether the caller may mint
  // tags inline (admins/owners). Gates the picker's "create tag" row.
  const [canCreateTag, setCanCreateTag] = useState(false);

  // ── Picker visibility ───────────────────────────
  const [showCategoryPicker, setShowCategoryPicker] = useState(false);
  const [showLocationPicker, setShowLocationPicker] = useState(false);
  const [showTagsPicker, setShowTagsPicker] = useState(false);
  const [categorySearch, setCategorySearch] = useState("");
  const [locationSearch, setLocationSearch] = useState("");

  // ── Custom fields state ─────────────────────────
  // Definitions are fetched whenever the selected category changes; values
  // are stored as a flat id -> string map so the same string representation
  // works for every input type (BOOLEAN serialises to "true"/"false", DATE
  // is an ISO string, OPTION is the option text, etc). The shape matches
  // what useEditAssetForm uses for the edit screen — keeps both screens'
  // logic parallel.
  const [customFieldDefs, setCustomFieldDefs] = useState<
    MobileCustomFieldDefinition[]
  >([]);
  const [customFieldValues, setCustomFieldValues] = useState<
    Record<string, string>
  >({});
  // why: start as `true` so the brief window between first render and the
  // fetch effect setting it explicitly can't be exploited by a very fast
  // tap on Create. Without this, `canSubmit` and the `handleSubmit` guard
  // both see `false` for one render cycle, opening a microsecond-wide
  // submit-bypass for the client-side required-fields check. The server
  // still rejects via 400, but proper UX shows the inline warning first.
  const [isCustomFieldsLoading, setIsCustomFieldsLoading] = useState(true);
  // why: surfacing the fetch failure is critical — without it the required-
  // field client guard silently becomes a no-op (empty `customFieldDefs`),
  // letting the user submit a payload the server will reject.
  const [customFieldsError, setCustomFieldsError] = useState<string | null>(
    null
  );
  // Bumped on each retry to re-run the load effect without changing org/cat.
  const [customFieldsRetryNonce, setCustomFieldsRetryNonce] = useState(0);

  // ── Load categories ─────────────────────────────
  const loadCategories = useCallback(async () => {
    if (!currentOrg) return;
    setIsCategoriesLoading(true);
    const { data } = await api.categories(currentOrg.id);
    if (data?.categories) {
      setCategories(data.categories);
    }
    setIsCategoriesLoading(false);
  }, [currentOrg]);

  // ── Load locations ──────────────────────────────
  // Every page of locations: the field searches only what it holds. See
  // useAllLocations for how loads, workspace switches and failures are handled.
  const fetchLocationsPage = useCallback(
    (orgId: string, page: number, perPage: number) =>
      api.locations(orgId, undefined, { page, perPage }),
    []
  );
  const {
    locations,
    isLocationsLoading,
    error: locationsError,
    truncated: isLocationsTruncated,
    loadLocations,
  } = useAllLocations(currentOrg?.id, fetchLocationsPage);
  // Set when the list is missing rows: a page failed, or the load hit its limit.
  const locationsNotice = incompleteListNotice({
    noun: "locations",
    error: locationsError,
    truncated: isLocationsTruncated,
    loaded: locations.length,
  });

  // ── Load tags ───────────────────────────────────
  // Guards against a stale response winning after an org switch: each call gets
  // a monotonic id and only the latest one commits. Also prunes selectedTags to
  // the refreshed list so tags picked under a previous org don't linger and get
  // rejected by the org-scoped create endpoint on submit.
  const latestTagsRequestRef = useRef(0);
  const loadTags = useCallback(async () => {
    if (!currentOrg) {
      setTags([]);
      setSelectedTags([]);
      return;
    }
    const requestId = ++latestTagsRequestRef.current;
    setIsTagsLoading(true);
    try {
      const { data } = await api.tags(currentOrg.id);
      if (requestId !== latestTagsRequestRef.current) return;
      const nextTags = data?.tags ?? [];
      setTags(nextTags);
      // Server-computed create capability (false on older servers).
      setCanCreateTag(data?.canCreate ?? false);
      setSelectedTags((prev) =>
        prev.filter((selected) =>
          nextTags.some((tag) => tag.id === selected.id)
        )
      );
    } finally {
      if (requestId === latestTagsRequestRef.current) {
        setIsTagsLoading(false);
      }
    }
  }, [currentOrg]);

  // Inline tag creation from the picker (admins/owners; the server enforces
  // `tag.create`). Adds the new tag to the local list so the dropdown shows it
  // without a refetch (the API helper already invalidated the cached list).
  const handleCreateTag = useCallback(
    async (name: string): Promise<Tag | null> => {
      if (!currentOrg) return null;
      const { data, error } = await api.createTag(currentOrg.id, name);
      if (error || !data?.tag) {
        Alert.alert("Couldn't create tag", error || "Please try again.");
        return null;
      }
      const tag = data.tag;
      setTags((prev) =>
        [...prev, tag].sort((a, b) => a.name.localeCompare(b.name))
      );
      return tag;
    },
    [currentOrg]
  );

  // ── Load custom fields for the selected category ──
  // Re-runs whenever the chosen category changes (including "no category").
  // Any existing values for fields that no longer apply to the new category
  // are pruned so we don't accidentally send stale data on submit. Uses an
  // AbortController so a fast category change cancels the in-flight request
  // (avoiding a stale response clobbering a newer one) and surfaces errors
  // explicitly so submit is blocked instead of silently bypassed.
  useEffect(() => {
    if (!currentOrg) return;
    const controller = new AbortController();
    setIsCustomFieldsLoading(true);
    setCustomFieldsError(null);
    api
      .customFields(currentOrg.id, selectedCategory?.id, controller.signal)
      .then(({ data, error }) => {
        if (controller.signal.aborted) return;
        if (error) {
          setCustomFieldsError(error);
          return;
        }
        const defs = data?.customFields ?? [];
        setCustomFieldDefs(defs);
        // Drop any values whose definition is no longer in scope
        const validIds = new Set(defs.map((d) => d.id));
        setCustomFieldValues((prev) => {
          const next: Record<string, string> = {};
          for (const id of Object.keys(prev)) {
            if (validIds.has(id)) next[id] = prev[id];
          }
          return next;
        });
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        setCustomFieldsError(
          err instanceof Error
            ? err.message
            : "Failed to load custom fields. Please retry."
        );
      })
      .finally(() => {
        if (!controller.signal.aborted) setIsCustomFieldsLoading(false);
      });
    return () => {
      controller.abort();
    };
  }, [currentOrg, selectedCategory?.id, customFieldsRetryNonce]);

  const retryLoadCustomFields = useCallback(() => {
    setCustomFieldsRetryNonce((n) => n + 1);
  }, []);

  useEffect(() => {
    loadCategories();
    loadLocations();
    loadTags();
  }, [loadCategories, loadLocations, loadTags]);

  // ── Unsaved changes guard ─────────────────────
  // Track whether the form was submitted successfully (skip guard on success)
  const didSubmitRef = useRef(false);
  const hasUnsavedChanges =
    title.trim().length > 0 ||
    description.trim().length > 0 ||
    valuation.trim().length > 0 ||
    !!selectedCategory ||
    !!selectedLocation ||
    selectedTags.length > 0 ||
    !!imageUri ||
    Object.values(customFieldValues).some((v) => v.trim() !== "");

  useDiscardGuard({
    active: hasUnsavedChanges,
    // A submitted form leaves freely
    decide: () => (didSubmitRef.current ? "leave" : "prompt"),
    title: "Discard changes?",
    message: "You have unsaved changes. Are you sure you want to leave?",
  });

  // ── Filtered picker lists ───────────────────────
  const filteredCategories = categorySearch
    ? categories.filter((c) =>
        c.name.toLowerCase().includes(categorySearch.toLowerCase())
      )
    : categories;

  // Closest matches first, so the cap below never hides the row being typed.
  const filteredLocations = searchRows(locations, locationSearch);
  // Draw at most a page of rows, led by the selected one when it sorts after
  // them; the search box reaches the rest.
  const shownLocations = visibleRows(filteredLocations, selectedLocation?.id);

  // ── Image Picker ───────────────────────────────
  const pickImage = async (source: "camera" | "library") => {
    if (!ImagePicker) {
      Alert.alert(
        "Rebuild Required",
        "Image picker requires a rebuilt dev client. Run: npx expo run:ios"
      );
      return;
    }

    // Asks for access, then opens the picker. A step that rejects is
    // reported, and the notice tells the person. `picker` holds the module
    // checked above, which the step callbacks cannot narrow on their own.
    const picker = ImagePicker;
    const opening = await openPicker(source, {
      requestAccess: () =>
        source === "camera"
          ? picker.requestCameraPermissionsAsync()
          : picker.requestMediaLibraryPermissionsAsync(),
      launch: () =>
        source === "camera"
          ? picker.launchCameraAsync({
              mediaTypes: ["images"],
              allowsEditing: true,
              aspect: [4, 3],
              quality: 0.8,
            })
          : picker.launchImageLibraryAsync({
              mediaTypes: ["images"],
              allowsEditing: true,
              aspect: [4, 3],
              quality: 0.8,
            }),
      report: reportPickerFailure,
    });

    if (opening.kind === "denied") {
      Alert.alert(
        "Permission needed",
        source === "camera"
          ? "Camera access is required to take photos."
          : "Photo library access is required to select images."
      );
      return;
    }
    if (opening.kind === "failed") {
      const failure = describePickerFailure(source);
      Alert.alert(failure.title, failure.message);
      return;
    }
    const result = opening.result;

    if (result.canceled || !result.assets?.[0]) return;

    const picked = result.assets[0];
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    setImageUri(picked.uri);
    setImageMimeType(picked.mimeType || "image/jpeg");
  };

  const handleImagePress = () => {
    if (Platform.OS === "ios") {
      ActionSheetIOS.showActionSheetWithOptions(
        {
          options: ["Cancel", "Take Photo", "Choose from Library"],
          cancelButtonIndex: 0,
        },
        (buttonIndex) => {
          if (buttonIndex === 1) pickImage("camera");
          else if (buttonIndex === 2) pickImage("library");
        }
      );
    } else {
      Alert.alert("Add Photo", "Choose a source", [
        { text: "Cancel", style: "cancel" },
        { text: "Take Photo", onPress: () => pickImage("camera") },
        { text: "Choose from Library", onPress: () => pickImage("library") },
      ]);
    }
  };

  // ── Stable onChange handlers per custom field ──
  // why: passing a new inline arrow on every render forces React to treat
  // each `CustomFieldInput` as having new props, defeating any memoization
  // and re-running effects inside it. We build one handler per field id and
  // cache them so a value change in field A doesn't re-create handlers for
  // fields B…Z. The map is rebuilt only when the set of field IDs changes.
  const customFieldChangeHandlers = useMemo(() => {
    const handlers: Record<string, (val: string) => void> = {};
    for (const def of customFieldDefs) {
      handlers[def.id] = (val: string) =>
        setCustomFieldValues((prev) => ({ ...prev, [def.id]: val }));
    }
    return handlers;
  }, [customFieldDefs]);

  // ── Build the custom-fields payload from the local string map ──
  // Empty strings are dropped so we don't send "I touched the input then
  // cleared it" — the server treats absence as "no value." For required
  // fields the absence is exactly what triggers the client-side guard.
  const buildCustomFieldsPayload = useCallback(() => {
    return customFieldDefs
      .map((def) => {
        const raw = customFieldValues[def.id];
        if (raw === undefined || raw.trim() === "") return null;
        return { id: def.id, value: raw };
      })
      .filter((cf): cf is { id: string; value: string } => cf !== null);
  }, [customFieldDefs, customFieldValues]);

  const descriptionTooLong = isAssetDescriptionTooLong(description);

  // ── Submit ──────────────────────────────────────
  const handleSubmit = async () => {
    const trimmedTitle = title.trim();
    if (trimmedTitle.length < 2) {
      Alert.alert("Validation", "Title must be at least 2 characters.");
      return;
    }
    if (descriptionTooLong) {
      Alert.alert("Validation", ASSET_DESCRIPTION_TOO_LONG_MESSAGE);
      return;
    }
    if (!currentOrg) return;

    // why: block submit if the custom-field definitions failed to load —
    // otherwise the required-field guard below silently passes on an empty
    // `customFieldDefs` array, letting the user POST a payload the server
    // will then reject with 400.
    if (customFieldsError) {
      Alert.alert(
        "Cannot create asset",
        "Custom fields failed to load. Please retry before submitting."
      );
      return;
    }
    if (isCustomFieldsLoading) {
      Alert.alert(
        "Please wait",
        "Custom fields are still loading. Try again in a moment."
      );
      return;
    }

    // why: enforce required custom fields BEFORE hitting the server so the
    // user sees a clear, immediate message instead of a 400 round-trip. The
    // server enforces the same contract — this is just a UX improvement.
    const missingRequired = customFieldDefs
      .filter((def) => def.required)
      .filter((def) => {
        const raw = customFieldValues[def.id];
        return raw === undefined || raw.trim() === "";
      })
      .map((def) => def.name);
    if (missingRequired.length > 0) {
      Alert.alert(
        "Missing required fields",
        `Please fill in: ${missingRequired.join(", ")}`
      );
      return;
    }

    const customFieldsPayload = buildCustomFieldsPayload();

    setIsSubmitting(true);
    const { data, error } = await api.createAsset(currentOrg.id, {
      title: trimmedTitle,
      description: description.trim() || undefined,
      categoryId: selectedCategory?.id,
      locationId: selectedLocation?.id,
      tags: selectedTags.length ? selectedTags.map((t) => t.id) : undefined,
      customFields:
        customFieldsPayload.length > 0 ? customFieldsPayload : undefined,
      qrId: qrId || undefined,
      // Same rule as the edit screen: a blank box is no value and is left
      // out, while a typed 0 is a real value and is sent.
      valuation: valuationFromInput(valuation) ?? undefined,
    });

    setIsSubmitting(false);

    if (error || !data) {
      Alert.alert("Error", error || "Failed to create asset.");
      return;
    }

    // Mark as submitted so the unsaved changes guard doesn't fire
    didSubmitRef.current = true;

    // Haptic feedback on success
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);

    const assetId = data.asset.id;

    // Fire image upload in the background (performance-first)
    if (imageUri) {
      api
        .updateImage(currentOrg.id, assetId, imageUri, imageMimeType)
        .then(({ error: uploadErr }) => {
          if (uploadErr) {
            Alert.alert(
              "Image Upload Failed",
              "The asset was created but the image couldn't be uploaded. You can add it from the asset detail screen."
            );
          }
        });
    }

    // Navigate to the newly created asset
    Alert.alert("Success", `"${data.asset.title}" created!`, [
      {
        text: "View Asset",
        onPress: () => router.replace(`/(tabs)/assets/${assetId}`),
      },
      {
        text: "Create Another",
        onPress: () => {
          didSubmitRef.current = false;
          setTitle("");
          setDescription("");
          setSelectedCategory(null);
          setSelectedLocation(null);
          setSelectedTags([]);
          setImageUri(null);
          setImageMimeType("image/jpeg");
          setCustomFieldValues({});
          setValuation("");
          setQrId(undefined);
          // The route still carries the old qrId; clear it too, or a screen
          // remount would re-seed the state and resurrect the banner.
          router.setParams({ qrId: undefined });
        },
      },
    ]);
  };

  const canSubmit =
    title.trim().length >= 2 &&
    !descriptionTooLong &&
    !isSubmitting &&
    !isCustomFieldsLoading &&
    !customFieldsError;

  return (
    <KeyboardAvoidingView
      style={styles.container}
      behavior={Platform.OS === "ios" ? "padding" : "height"}
      keyboardVerticalOffset={100}
    >
      <ScrollView
        style={styles.scroll}
        contentContainerStyle={styles.scrollContent}
        keyboardShouldPersistTaps="handled"
      >
        {/* ── QR Link Banner (when creating from scanned QR) ── */}
        {qrId && (
          <View style={styles.qrBanner}>
            <Ionicons name="qr-code-outline" size={20} color={colors.primary} />
            <View style={styles.qrBannerText}>
              <Text style={styles.qrBannerTitle}>QR Code Ready to Link</Text>
              <Text style={styles.qrBannerSubtitle}>
                This asset will be linked to the scanned QR code
              </Text>
            </View>
          </View>
        )}

        {/* ── Photo (optional) ─────────────────────── */}
        <TouchableOpacity
          style={styles.imagePicker}
          onPress={handleImagePress}
          activeOpacity={0.7}
          accessibilityLabel={imageUri ? "Change photo" : "Add a photo"}
          accessibilityRole="button"
        >
          {imageUri ? (
            <View style={styles.imagePreviewContainer}>
              <Image
                key={imageUri}
                source={{ uri: imageUri }}
                style={styles.imagePreview}
                contentFit="cover"
                cachePolicy="memory-disk"
                onError={() => {
                  // On Android, temporary file:// URIs from the camera can
                  // become inaccessible. Log for debugging but don't crash.
                  console.warn(
                    "[NewAsset] Image preview failed to load:",
                    imageUri
                  );
                }}
              />
              <View style={styles.imageOverlay}>
                <Ionicons name="camera-outline" size={16} color="#fff" />
                <Text style={styles.imageOverlayText}>Change Photo</Text>
              </View>
            </View>
          ) : (
            <View style={styles.imagePlaceholder}>
              <Ionicons
                name="camera-outline"
                size={32}
                color={colors.mutedLight}
              />
              <Text style={styles.imagePlaceholderText}>Add Photo</Text>
              <Text style={styles.imagePlaceholderHint}>Optional</Text>
            </View>
          )}
        </TouchableOpacity>

        {/* ── Title (required) ─────────────────────── */}
        <View style={styles.field}>
          <Text style={styles.label}>
            Title <Text style={styles.required}>*</Text>
          </Text>
          <TextInput
            style={styles.input}
            value={title}
            onChangeText={setTitle}
            placeholder="e.g. MacBook Pro 14″"
            placeholderTextColor={colors.placeholderText}
            autoFocus
            returnKeyType="next"
            maxLength={100}
            accessibilityLabel={labelForRequired("Title")}
          />
          {title.length > 0 && title.trim().length < 2 && (
            <Text
              style={styles.errorHint}
              accessibilityRole="alert"
              accessibilityLiveRegion="polite"
            >
              Must be at least 2 characters
            </Text>
          )}
        </View>

        {/* ── Description (optional) ───────────────── */}
        <View style={styles.field}>
          <Text style={styles.label}>Description</Text>
          <TextInput
            style={[styles.input, styles.textArea]}
            value={description}
            onChangeText={setDescription}
            placeholder="Optional description..."
            placeholderTextColor={colors.placeholderText}
            multiline
            textAlignVertical="top"
            accessibilityLabel="Description"
          />
          <CharacterCount
            count={countCharacters(description)}
            max={ASSET_DESCRIPTION_MAX_LENGTH}
          />
          {descriptionTooLong && (
            <Text
              style={styles.errorHint}
              accessibilityRole="alert"
              accessibilityLiveRegion="polite"
            >
              {ASSET_DESCRIPTION_TOO_LONG_MESSAGE}
            </Text>
          )}
        </View>

        {/* ── Value (optional) ─────────────────────── */}
        <ValuationField
          value={valuation}
          onChange={setValuation}
          currency={currentOrg?.currency ?? "USD"}
        />

        {/* ── Category Picker ──────────────────────── */}
        <View style={styles.field}>
          <Text style={styles.label}>Category</Text>
          <TouchableOpacity
            style={styles.pickerButton}
            onPress={() => {
              setShowCategoryPicker(!showCategoryPicker);
              setShowLocationPicker(false);
              setShowTagsPicker(false);
            }}
            accessibilityLabel={
              selectedCategory
                ? `Category: ${selectedCategory.name}, tap to change`
                : "Select a category"
            }
            accessibilityRole="button"
          >
            {selectedCategory ? (
              <View style={styles.pickerSelected}>
                <View
                  style={[
                    styles.categoryDot,
                    {
                      backgroundColor: selectedCategory.color || colors.muted,
                    },
                  ]}
                />
                <Text style={styles.pickerSelectedText}>
                  {selectedCategory.name}
                </Text>
              </View>
            ) : (
              <Text style={styles.pickerPlaceholder}>Select a category...</Text>
            )}
            <Ionicons
              name={showCategoryPicker ? "chevron-up" : "chevron-down"}
              size={18}
              color={colors.mutedLight}
            />
          </TouchableOpacity>

          {showCategoryPicker && (
            <View style={styles.pickerDropdown}>
              {categories.length > 5 && (
                <TextInput
                  style={styles.pickerSearch}
                  value={categorySearch}
                  onChangeText={setCategorySearch}
                  placeholder="Search categories..."
                  placeholderTextColor={colors.placeholderText}
                  accessibilityLabel="Search categories"
                />
              )}
              {isCategoriesLoading ? (
                <ActivityIndicator
                  style={styles.pickerLoading}
                  color={colors.muted}
                />
              ) : filteredCategories.length === 0 ? (
                <Text style={styles.pickerEmpty}>No categories found</Text>
              ) : (
                <ScrollView
                  nestedScrollEnabled
                  keyboardShouldPersistTaps="handled"
                >
                  {filteredCategories.map((cat) => (
                    <TouchableOpacity
                      key={cat.id}
                      style={[
                        styles.pickerItem,
                        selectedCategory?.id === cat.id &&
                          styles.pickerItemSelected,
                      ]}
                      onPress={() => {
                        setSelectedCategory(
                          selectedCategory?.id === cat.id ? null : cat
                        );
                        setShowCategoryPicker(false);
                        setCategorySearch("");
                      }}
                    >
                      <View
                        style={[
                          styles.categoryDot,
                          { backgroundColor: cat.color || colors.muted },
                        ]}
                      />
                      <Text style={styles.pickerItemText}>{cat.name}</Text>
                      {selectedCategory?.id === cat.id && (
                        <Ionicons
                          name="checkmark"
                          size={18}
                          color={colors.iconActive}
                        />
                      )}
                    </TouchableOpacity>
                  ))}
                </ScrollView>
              )}
              {selectedCategory && (
                <TouchableOpacity
                  style={styles.pickerClear}
                  onPress={() => {
                    setSelectedCategory(null);
                    setShowCategoryPicker(false);
                    setCategorySearch("");
                  }}
                >
                  <Text style={styles.pickerClearText}>Clear selection</Text>
                </TouchableOpacity>
              )}
            </View>
          )}
        </View>

        {/* ── Location Picker ──────────────────────── */}
        <View style={styles.field}>
          <Text style={styles.label}>Location</Text>
          <TouchableOpacity
            style={styles.pickerButton}
            onPress={() => {
              setShowLocationPicker(!showLocationPicker);
              setShowCategoryPicker(false);
              setShowTagsPicker(false);
            }}
            accessibilityLabel={
              selectedLocation
                ? `Location: ${selectedLocation.name}, tap to change`
                : "Select a location"
            }
            accessibilityRole="button"
          >
            {selectedLocation ? (
              <View style={styles.pickerSelected}>
                <Ionicons
                  name="location-outline"
                  size={16}
                  color={colors.iconDefault}
                />
                <Text style={styles.pickerSelectedText}>
                  {selectedLocation.name}
                </Text>
              </View>
            ) : (
              <Text style={styles.pickerPlaceholder}>Select a location...</Text>
            )}
            <Ionicons
              name={showLocationPicker ? "chevron-up" : "chevron-down"}
              size={18}
              color={colors.mutedLight}
            />
          </TouchableOpacity>

          {showLocationPicker && (
            <View style={styles.pickerDropdown}>
              {locations.length > 5 && (
                <TextInput
                  style={styles.pickerSearch}
                  value={locationSearch}
                  onChangeText={setLocationSearch}
                  placeholder="Search locations..."
                  placeholderTextColor={colors.placeholderText}
                  accessibilityLabel="Search locations"
                />
              )}
              {isLocationsLoading ? (
                <ActivityIndicator
                  style={styles.pickerLoading}
                  color={colors.muted}
                />
              ) : filteredLocations.length === 0 ? (
                <Text style={styles.pickerEmpty}>No locations found</Text>
              ) : (
                <ScrollView
                  nestedScrollEnabled
                  keyboardShouldPersistTaps="handled"
                >
                  {shownLocations.rows.map((loc) => (
                    <TouchableOpacity
                      key={loc.id}
                      style={[
                        styles.pickerItem,
                        selectedLocation?.id === loc.id &&
                          styles.pickerItemSelected,
                      ]}
                      onPress={() => {
                        setSelectedLocation(
                          selectedLocation?.id === loc.id ? null : loc
                        );
                        setShowLocationPicker(false);
                        setLocationSearch("");
                      }}
                    >
                      <Ionicons
                        name="location-outline"
                        size={16}
                        color={colors.muted}
                      />
                      <Text style={styles.pickerItemText}>{loc.name}</Text>
                      {selectedLocation?.id === loc.id && (
                        <Ionicons
                          name="checkmark"
                          size={18}
                          color={colors.iconActive}
                        />
                      )}
                    </TouchableOpacity>
                  ))}
                  {/* Last row of the list, so it scrolls with the rows instead
                      of taking fixed height from them. */}
                  {shownLocations.hiddenCount > 0 && (
                    <Text style={styles.pickerHint}>
                      {moreRowsHint(
                        shownLocations.rows.length,
                        filteredLocations.length
                      )}
                    </Text>
                  )}
                </ScrollView>
              )}
              {selectedLocation && (
                <TouchableOpacity
                  style={styles.pickerClear}
                  onPress={() => {
                    setSelectedLocation(null);
                    setShowLocationPicker(false);
                    setLocationSearch("");
                  }}
                >
                  <Text style={styles.pickerClearText}>Clear selection</Text>
                </TouchableOpacity>
              )}
            </View>
          )}
          {showLocationPicker && !isLocationsLoading && locationsNotice && (
            <IncompleteListNotice
              notice={locationsNotice}
              onRetry={loadLocations}
              retryLabel="Retry loading locations"
            />
          )}
        </View>

        {/* ── Tags Picker (multi-select) ───────────── */}
        <TagPickerField
          tags={tags}
          selectedTags={selectedTags}
          onChange={setSelectedTags}
          isLoading={isTagsLoading}
          isOpen={showTagsPicker}
          onToggle={(next) => {
            setShowTagsPicker(next);
            // Keep only one dropdown open at a time.
            if (next) {
              setShowCategoryPicker(false);
              setShowLocationPicker(false);
            }
          }}
          canCreate={canCreateTag}
          onCreateTag={handleCreateTag}
        />

        {/* ── Custom Fields (scoped to selected category) ────────── */}
        {isCustomFieldsLoading ? (
          <View style={styles.customFieldsLoading}>
            <ActivityIndicator size="small" color={colors.muted} />
            <Text style={styles.customFieldsLoadingText}>
              Loading custom fields…
            </Text>
          </View>
        ) : customFieldsError ? (
          <View style={styles.customFieldsErrorBox}>
            <Ionicons
              name="alert-circle-outline"
              size={18}
              color={colors.error}
            />
            <View style={styles.customFieldsErrorBody}>
              <Text
                style={styles.customFieldsErrorText}
                accessibilityRole="alert"
                accessibilityLiveRegion="polite"
              >
                Couldn&apos;t load custom fields. Submission is disabled until
                this succeeds.
              </Text>
              <Text style={styles.customFieldsErrorDetail}>
                {customFieldsError}
              </Text>
              <TouchableOpacity
                onPress={retryLoadCustomFields}
                accessibilityRole="button"
                accessibilityLabel="Retry loading custom fields"
                style={styles.customFieldsRetryButton}
              >
                <Ionicons name="refresh" size={14} color={colors.primary} />
                <Text style={styles.customFieldsRetryText}>Retry</Text>
              </TouchableOpacity>
            </View>
          </View>
        ) : customFieldDefs.length > 0 ? (
          <View style={styles.customFieldsSection}>
            <Text style={styles.sectionLabel}>Custom Fields</Text>
            {customFieldDefs.map((def) => (
              <View key={def.id} style={styles.field}>
                <Text style={styles.label}>
                  {def.name}
                  {def.required ? (
                    <Text style={styles.required}> *</Text>
                  ) : null}
                  {def.helpText ? (
                    <LinkedText
                      text={` - ${def.helpText}`}
                      style={styles.helpText}
                    />
                  ) : null}
                </Text>
                <CustomFieldInput
                  field={{
                    id: def.id,
                    name: def.name,
                    type: def.type,
                    helpText: def.helpText,
                    required: def.required,
                    options: def.options,
                    format: def.format,
                  }}
                  value={customFieldValues[def.id] ?? ""}
                  onChange={customFieldChangeHandlers[def.id]}
                />
              </View>
            ))}
          </View>
        ) : null}
      </ScrollView>

      {/* ── Bottom action bar ──────────────────────── */}
      <View style={styles.bottomBar}>
        <TouchableOpacity
          style={[
            styles.submitButton,
            !canSubmit && styles.submitButtonDisabled,
          ]}
          disabled={!canSubmit}
          onPress={handleSubmit}
          accessibilityLabel={isSubmitting ? "Creating asset" : "Create asset"}
          accessibilityRole="button"
        >
          {isSubmitting ? (
            <ActivityIndicator color={colors.primaryForeground} size="small" />
          ) : (
            <>
              <Ionicons
                name="add-circle"
                size={20}
                color={colors.primaryForeground}
              />
              <Text style={styles.submitButtonText}>Create Asset</Text>
            </>
          )}
        </TouchableOpacity>
      </View>
    </KeyboardAvoidingView>
  );
}

const useStyles = createStyles((colors, shadows) => ({
  container: {
    flex: 1,
    backgroundColor: colors.backgroundSecondary,
  },
  scroll: {
    flex: 1,
  },
  scrollContent: {
    padding: spacing.lg,
    paddingBottom: 120,
  },

  // ── QR Link Banner ───────────────────────────
  qrBanner: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.md,
    backgroundColor: "rgba(239, 104, 32, 0.1)",
    borderWidth: 1,
    borderColor: "rgba(239, 104, 32, 0.3)",
    borderRadius: borderRadius.lg,
    padding: spacing.md,
    marginBottom: spacing.lg,
  },
  qrBannerText: {
    flex: 1,
  },
  qrBannerTitle: {
    fontSize: fontSize.sm,
    fontWeight: "600",
    color: colors.primary,
  },
  qrBannerSubtitle: {
    fontSize: fontSize.xs,
    color: colors.muted,
    marginTop: 2,
  },

  // ── Image picker ─────────────────────────────
  imagePicker: {
    marginBottom: spacing.lg,
  },
  imagePlaceholder: {
    height: 160,
    borderWidth: 2,
    borderStyle: "dashed",
    borderColor: colors.gray300,
    borderRadius: borderRadius.lg,
    justifyContent: "center",
    alignItems: "center",
    backgroundColor: colors.backgroundTertiary,
    gap: spacing.xs,
  },
  imagePlaceholderText: {
    fontSize: fontSize.base,
    fontWeight: "600",
    color: colors.muted,
  },
  imagePlaceholderHint: {
    fontSize: fontSize.sm,
    color: colors.mutedLight,
  },
  imagePreviewContainer: {
    height: 180,
    borderRadius: borderRadius.lg,
    overflow: "hidden",
    position: "relative",
  },
  imagePreview: {
    width: "100%",
    height: "100%",
  },
  imageOverlay: {
    position: "absolute",
    bottom: 0,
    left: 0,
    right: 0,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    paddingVertical: 8,
    backgroundColor: "rgba(0,0,0,0.55)",
  },
  imageOverlayText: {
    fontSize: fontSize.sm,
    fontWeight: "600",
    color: "#fff",
  },

  // ── Field ─────────────────────────────────────
  field: {
    marginBottom: spacing.lg,
  },
  label: {
    fontSize: fontSize.base,
    fontWeight: "600",
    color: colors.foreground,
    marginBottom: spacing.xs,
  },
  required: {
    color: colors.error,
  },
  input: {
    backgroundColor: colors.white,
    borderWidth: 1,
    borderColor: colors.gray300,
    borderRadius: borderRadius.sm,
    paddingHorizontal: 14,
    paddingVertical: 12,
    fontSize: fontSize.lg,
    color: colors.foreground,
    ...shadows.sm,
  },
  textArea: {
    // Grows with the text to about ten lines, then scrolls inside. A
    // `numberOfLines` prop would cap it at that many lines on iOS.
    minHeight: 80,
    maxHeight: 260,
    paddingTop: 12,
  },
  errorHint: {
    fontSize: fontSize.sm,
    color: colors.error,
    marginTop: 4,
  },

  // ── Picker ────────────────────────────────────
  pickerButton: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    backgroundColor: colors.white,
    borderWidth: 1,
    borderColor: colors.gray300,
    borderRadius: borderRadius.sm,
    paddingHorizontal: 14,
    paddingVertical: 12,
    ...shadows.sm,
  },
  pickerPlaceholder: {
    fontSize: fontSize.lg,
    color: colors.mutedLight,
  },
  pickerSelected: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
  },
  pickerSelectedText: {
    fontSize: fontSize.lg,
    color: colors.foreground,
    fontWeight: "500",
  },
  pickerDropdown: {
    backgroundColor: colors.white,
    borderWidth: 1,
    borderColor: colors.gray300,
    borderRadius: borderRadius.sm,
    marginTop: spacing.xs,
    maxHeight: DROPDOWN_MAX_HEIGHT,
    ...shadows.md,
  },
  pickerSearch: {
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
    paddingHorizontal: 14,
    paddingVertical: 10,
    fontSize: fontSize.base,
    color: colors.foreground,
  },
  pickerLoading: {
    padding: spacing.lg,
  },
  pickerHint: {
    paddingHorizontal: 14,
    paddingVertical: spacing.sm,
    textAlign: "center",
    color: colors.mutedLight,
    fontSize: fontSize.sm,
  },
  pickerEmpty: {
    padding: spacing.lg,
    textAlign: "center",
    color: colors.mutedLight,
    fontSize: fontSize.base,
  },
  pickerItem: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 14,
    paddingVertical: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.border,
    gap: spacing.sm,
  },
  pickerItemSelected: {
    backgroundColor: colors.backgroundTertiary,
  },
  pickerItemText: {
    flex: 1,
    fontSize: fontSize.base,
    color: colors.foreground,
  },
  pickerClear: {
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderTopWidth: 1,
    borderTopColor: colors.border,
    alignItems: "center",
  },
  pickerClearText: {
    fontSize: fontSize.sm,
    color: colors.error,
    fontWeight: "500",
  },
  categoryDot: {
    width: 10,
    height: 10,
    borderRadius: 5,
  },

  // ── Custom fields ──────────────────────────────
  customFieldsSection: {
    marginTop: spacing.md,
    paddingTop: spacing.lg,
    borderTopWidth: 1,
    borderTopColor: colors.border,
  },
  sectionLabel: {
    fontSize: fontSize.sm,
    fontWeight: "600",
    color: colors.muted,
    textTransform: "uppercase",
    letterSpacing: 0.5,
    marginBottom: spacing.md,
  },
  helpText: {
    fontWeight: "400",
    color: colors.mutedLight,
    fontSize: fontSize.sm,
  },
  customFieldsLoading: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    paddingVertical: spacing.lg,
    paddingTop: spacing.lg,
    marginTop: spacing.md,
    borderTopWidth: 1,
    borderTopColor: colors.border,
  },
  customFieldsLoadingText: {
    fontSize: fontSize.sm,
    color: colors.muted,
  },
  customFieldsErrorBox: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: spacing.sm,
    marginTop: spacing.md,
    paddingTop: spacing.lg,
    paddingHorizontal: spacing.md,
    paddingBottom: spacing.md,
    borderTopWidth: 1,
    borderTopColor: colors.border,
  },
  customFieldsErrorBody: {
    flex: 1,
    gap: spacing.xs,
  },
  customFieldsErrorText: {
    fontSize: fontSize.base,
    color: colors.error,
    fontWeight: "600",
  },
  customFieldsErrorDetail: {
    fontSize: fontSize.sm,
    color: colors.muted,
  },
  customFieldsRetryButton: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.xs,
    alignSelf: "flex-start",
    marginTop: spacing.xs,
  },
  customFieldsRetryText: {
    fontSize: fontSize.base,
    color: colors.primary,
    fontWeight: "600",
  },

  // ── Bottom bar ────────────────────────────────
  bottomBar: {
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
    paddingBottom: spacing.xxxl,
    backgroundColor: colors.white,
    borderTopWidth: 1,
    borderTopColor: colors.border,
    ...shadows.lg,
  },
  submitButton: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: colors.primary,
    paddingVertical: 14,
    borderRadius: borderRadius.md,
    gap: spacing.sm,
  },
  submitButtonDisabled: {
    opacity: 0.5,
  },
  submitButtonText: {
    color: colors.primaryForeground,
    fontSize: fontSize.lg,
    fontWeight: "600",
  },
}));
