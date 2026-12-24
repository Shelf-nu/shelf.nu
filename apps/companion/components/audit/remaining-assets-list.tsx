import React, { useState, useCallback } from "react";
import {
  View,
  Text,
  FlatList,
  TouchableOpacity,
  Modal,
  useWindowDimensions,
} from "react-native";
import { Image } from "expo-image";
import { Ionicons } from "@expo/vector-icons";
import { auditCountLabel } from "@shelf/labels";
import { useTheme } from "@/lib/theme-context";
import { useScanListTaps } from "@/components/scanner/hardware-scan-catcher";
import { useOverlayEdges } from "@/lib/use-safe-edges";
import { createStyles } from "@/lib/create-styles";
import { fontSize, spacing, borderRadius } from "@/lib/constants";

const REMAINING_ITEM_HEIGHT = 64;
const keyExtractor = (item: RemainingAsset) => item.id;

export type RemainingAsset = {
  id: string;
  name: string;
  thumbnailImage: string | null;
  mainImage: string | null;
  locationName: string | null;
  categoryName: string | null;
  /** Units expected, for a quantity-tracked asset; null otherwise. */
  expectedQuantity?: number | null;
  unitOfMeasure?: string | null;
};

type RemainingAssetsListProps = {
  items: RemainingAsset[];
};

export function RemainingAssetsList({ items }: RemainingAssetsListProps) {
  const { colors } = useTheme();
  const styles = useStyles();
  const listTaps = useScanListTaps();
  // Clears a side rail or camera cutout in the full-window image viewer.
  const overlayEdges = useOverlayEdges();
  const [previewAsset, setPreviewAsset] = useState<RemainingAsset | null>(null);
  // The preview fills the live window, so it follows a rotation or a resize.
  const { width: windowWidth, height: windowHeight } = useWindowDimensions();

  const handlePreviewImage = useCallback((item: RemainingAsset) => {
    const imageUri = item.mainImage || item.thumbnailImage;
    if (imageUri) {
      setPreviewAsset(item);
    }
  }, []);

  const renderItem = useCallback(
    ({ item }: { item: RemainingAsset }) => {
      const hasImage = !!(item.mainImage || item.thumbnailImage);
      return (
        <View style={styles.remainingItem}>
          {item.thumbnailImage ? (
            <TouchableOpacity
              onPress={() => handlePreviewImage(item)}
              activeOpacity={0.7}
              accessibilityLabel={`View larger image of ${item.name}`}
              accessibilityRole="button"
            >
              <Image
                source={{ uri: item.thumbnailImage }}
                style={styles.remainingImage}
                contentFit="cover"
              />
              {hasImage && (
                <View style={styles.remainingImageZoomBadge}>
                  <Ionicons name="expand-outline" size={10} color="#fff" />
                </View>
              )}
            </TouchableOpacity>
          ) : (
            <View
              style={[styles.remainingImage, styles.remainingImagePlaceholder]}
            >
              <Ionicons name="cube-outline" size={16} color={colors.gray300} />
            </View>
          )}
          <View style={styles.remainingItemInfo}>
            <Text style={styles.remainingItemName} numberOfLines={1}>
              {item.name}
            </Text>
            {/* The expected units join the meta line rather than adding a
                third line: the row has a fixed height (REMAINING_ITEM_HEIGHT). */}
            {(item.locationName ||
              item.categoryName ||
              typeof item.expectedQuantity === "number") && (
              <View style={styles.remainingMetaRow}>
                {typeof item.expectedQuantity === "number" ? (
                  <View style={styles.remainingMetaPart}>
                    <Ionicons
                      name="layers-outline"
                      size={12}
                      color={colors.mutedLight}
                    />
                    <Text style={styles.remainingMeta} numberOfLines={1}>
                      {auditCountLabel(
                        {
                          status: "PENDING",
                          expectedQuantity: item.expectedQuantity,
                        },
                        item.unitOfMeasure
                      )}
                    </Text>
                  </View>
                ) : null}
                {item.locationName ? (
                  <View style={styles.remainingMetaPart}>
                    <Ionicons
                      name="location-outline"
                      size={12}
                      color={colors.mutedLight}
                    />
                    <Text style={styles.remainingMeta} numberOfLines={1}>
                      {item.locationName}
                    </Text>
                  </View>
                ) : null}
                {item.categoryName ? (
                  <View style={styles.remainingMetaPart}>
                    <Ionicons
                      name="pricetag-outline"
                      size={12}
                      color={colors.mutedLight}
                    />
                    <Text style={styles.remainingMeta} numberOfLines={1}>
                      {item.categoryName}
                    </Text>
                  </View>
                ) : null}
              </View>
            )}
          </View>
        </View>
      );
    },
    [colors, styles, handlePreviewImage]
  );

  const getItemLayout = useCallback(
    (_: any, index: number) => ({
      length: REMAINING_ITEM_HEIGHT,
      offset: REMAINING_ITEM_HEIGHT * index,
      index,
    }),
    []
  );

  if (items.length === 0) {
    return (
      <View style={styles.empty}>
        <Ionicons
          name="checkmark-done-outline"
          size={24}
          color={colors.success}
        />
        <Text style={styles.emptyText}>All expected assets found!</Text>
      </View>
    );
  }

  return (
    <>
      <FlatList
        data={items}
        // Taps reach the controls while the scan screen's hidden field may be
        // focused (see useScanListTaps).
        keyboardShouldPersistTaps={listTaps}
        renderItem={renderItem}
        keyExtractor={keyExtractor}
        getItemLayout={getItemLayout}
        removeClippedSubviews
        maxToRenderPerBatch={10}
        windowSize={5}
        initialNumToRender={10}
        style={styles.list}
        showsVerticalScrollIndicator={false}
      />

      {/* Image Preview Modal */}
      <Modal
        visible={!!previewAsset}
        transparent
        animationType="fade"
        onRequestClose={() => setPreviewAsset(null)}
      >
        <TouchableOpacity
          style={styles.previewOverlay}
          activeOpacity={1}
          onPress={() => setPreviewAsset(null)}
          accessibilityViewIsModal={true}
          accessibilityLabel="Close image preview"
        >
          <TouchableOpacity
            style={[
              styles.previewCloseBtn,
              { top: overlayEdges.top, right: overlayEdges.right + 20 },
            ]}
            onPress={() => setPreviewAsset(null)}
            accessibilityLabel="Close"
            accessibilityRole="button"
          >
            <Ionicons name="close" size={28} color="#fff" />
          </TouchableOpacity>

          {previewAsset && (
            <View
              style={[
                styles.previewContent,
                // Centred between the side insets rather than the window
                // edges, so a rail on one side never covers the image.
                {
                  marginLeft: overlayEdges.left,
                  marginRight: overlayEdges.right,
                },
              ]}
              onStartShouldSetResponder={() => true}
            >
              <Image
                source={{
                  uri:
                    previewAsset.mainImage || previewAsset.thumbnailImage || "",
                }}
                style={{
                  width:
                    windowWidth - 40 - overlayEdges.left - overlayEdges.right,
                  height: windowHeight * 0.55,
                }}
                contentFit="contain"
              />
              <Text style={styles.previewAssetName} numberOfLines={2}>
                {previewAsset.name}
              </Text>
            </View>
          )}
        </TouchableOpacity>
      </Modal>
    </>
  );
}

const useStyles = createStyles((colors) => ({
  list: {
    flex: 1,
  },
  empty: {
    flex: 1,
    justifyContent: "center",
    alignItems: "center",
    gap: spacing.sm,
  },
  emptyText: {
    fontSize: fontSize.sm,
    color: colors.muted,
  },
  remainingItem: {
    flexDirection: "row",
    alignItems: "center",
    backgroundColor: colors.white,
    borderRadius: borderRadius.md,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    marginBottom: spacing.xs,
    borderWidth: 1,
    borderColor: colors.border,
    gap: spacing.sm,
    height: REMAINING_ITEM_HEIGHT,
  },
  remainingImage: {
    width: 32,
    height: 32,
    borderRadius: borderRadius.sm,
  },
  remainingImagePlaceholder: {
    backgroundColor: colors.backgroundTertiary,
    justifyContent: "center",
    alignItems: "center",
  },
  remainingItemInfo: {
    flex: 1,
    gap: 2,
  },
  remainingItemName: {
    fontSize: fontSize.sm,
    fontWeight: "500" as const,
    color: colors.foreground,
  },
  remainingMetaRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
  },
  remainingMetaPart: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    flexShrink: 1,
  },
  remainingMeta: {
    fontSize: fontSize.xs,
    color: colors.muted,
    flexShrink: 1,
  },
  remainingImageZoomBadge: {
    position: "absolute",
    bottom: -2,
    right: -2,
    width: 16,
    height: 16,
    borderRadius: 8,
    backgroundColor: "rgba(0,0,0,0.6)",
    justifyContent: "center",
    alignItems: "center",
  },
  previewOverlay: {
    flex: 1,
    backgroundColor: "rgba(0,0,0,0.92)",
    justifyContent: "center",
    alignItems: "center",
  },
  // `top` and `right` come from the window's insets at render time.
  previewCloseBtn: {
    position: "absolute",
    zIndex: 10,
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: "rgba(255,255,255,0.15)",
    justifyContent: "center",
    alignItems: "center",
  },
  previewContent: {
    alignItems: "center",
    gap: spacing.md,
  },
  previewAssetName: {
    fontSize: fontSize.lg,
    fontWeight: "600",
    color: "#fff",
    textAlign: "center",
    paddingHorizontal: spacing.xxl,
  },
}));
