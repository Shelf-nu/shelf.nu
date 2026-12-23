import type { Prisma } from "@prisma/client";
import { AssetType, type CustomFieldType } from "@prisma/client";
import { URL_SHAPED_VALUE, expectValueOnlyInTag } from "@helpers/note-tags";
import {
  andAssetWhere,
  applyArchivedFilter,
  compareCustomFieldValues,
  detectPotentialChanges,
  detectCustomFieldChanges,
  getArchivedFilterFromParams,
  getAssetsWhereInput,
  getCustomFieldUpdateNoteContent,
  getInitialPlacementNoteContent,
  getKitLocationUpdateNoteContent,
  getLocationUpdateNoteContent,
  planCustomFieldValueWrites,
} from "./utils.server";

// @vitest-environment node
// 👋 see https://vitest.dev/guide/environment.html#environments-for-specific-files

// why: prevent DB connections when utils import transitively reaches location descendants helper
vitest.mock("~/modules/location/descendants.server", () => ({
  getLocationDescendantIds: vitest.fn().mockResolvedValue([]),
}));

// why: controlling display value formatting for different custom field types (boolean, multiline text) in note generation tests
vitest.mock("~/utils/custom-fields", () => ({
  getCustomFieldDisplayValue: vitest.fn((value: any) => {
    if (!value) return null;

    // Simulate boolean field behavior
    if (Object.hasOwnProperty.call(value, "valueBoolean")) {
      return value.valueBoolean ? "Yes" : "No";
    }

    // Simulate multi-line text field behavior (returns React node object)
    if (value.valueMultiLineText) {
      return { type: "div", children: "rendered markdown" }; // Mock React node
    }

    // Default behavior
    if (typeof value === "string") return value;
    if (value.raw) return String(value.raw);
    return String(value);
  }),
}));

describe("compareCustomFieldValues", () => {
  describe("null/undefined handling", () => {
    it("should return false when both values are null", () => {
      const result = compareCustomFieldValues(null, null, "TEXT");
      expect(result).toBe(false);
    });

    it("should return false when both values are undefined", () => {
      const result = compareCustomFieldValues(undefined, undefined, "TEXT");
      expect(result).toBe(false);
    });

    it("should return true when old value is null and new value exists", () => {
      const result = compareCustomFieldValues(null, { raw: "new" }, "TEXT");
      expect(result).toBe(true);
    });

    it("should return true when new value is null and old value exists", () => {
      const result = compareCustomFieldValues({ raw: "old" }, null, "TEXT");
      expect(result).toBe(true);
    });
  });

  describe("DATE type comparison", () => {
    it("should return false for identical dates", () => {
      const date = "2024-01-15";
      const oldValue = { raw: date };
      const newValue = { raw: date };

      const result = compareCustomFieldValues(oldValue, newValue, "DATE");
      expect(result).toBe(false);
    });

    it("should return true for different dates", () => {
      const oldValue = { raw: "2024-01-15" };
      const newValue = { raw: "2024-01-16" };

      const result = compareCustomFieldValues(oldValue, newValue, "DATE");
      expect(result).toBe(true);
    });

    it("should fallback to string comparison for invalid dates", () => {
      const oldValue = { raw: "invalid-date" };
      const newValue = { raw: "another-invalid" };

      const result = compareCustomFieldValues(oldValue, newValue, "DATE");
      expect(result).toBe(true);
    });

    it("should return false for invalid dates that are identical", () => {
      const invalidDate = "not-a-date";
      const oldValue = { raw: invalidDate };
      const newValue = { raw: invalidDate };

      const result = compareCustomFieldValues(oldValue, newValue, "DATE");
      expect(result).toBe(false); // String comparison: "not-a-date" === "not-a-date"
    });
  });

  describe("BOOLEAN type comparison", () => {
    it("should return false for identical boolean values", () => {
      const oldValue = { raw: true };
      const newValue = { raw: true };

      const result = compareCustomFieldValues(oldValue, newValue, "BOOLEAN");
      expect(result).toBe(false);
    });

    it("should return true for different boolean values", () => {
      const oldValue = { raw: true };
      const newValue = { raw: false };

      const result = compareCustomFieldValues(oldValue, newValue, "BOOLEAN");
      expect(result).toBe(true);
    });

    it("should handle truthy/falsy conversion correctly", () => {
      const oldValue = { raw: 1 };
      const newValue = { raw: 0 };

      const result = compareCustomFieldValues(oldValue, newValue, "BOOLEAN");
      expect(result).toBe(true);
    });

    it("should handle string boolean conversion", () => {
      const oldValue = { raw: "true" };
      const newValue = { raw: "false" };

      const result = compareCustomFieldValues(oldValue, newValue, "BOOLEAN");
      expect(result).toBe(true); // "true" normalizes to true, "false" normalizes to false
    });

    it("should handle numeric boolean conversion", () => {
      const oldValue = { raw: "1" };
      const newValue = { raw: "0" };

      const result = compareCustomFieldValues(oldValue, newValue, "BOOLEAN");
      expect(result).toBe(true); // "1" normalizes to true, "0" normalizes to false
    });

    it("should handle case-insensitive boolean strings", () => {
      const oldValue = { raw: "TRUE" };
      const newValue = { raw: "true" };

      const result = compareCustomFieldValues(oldValue, newValue, "BOOLEAN");
      expect(result).toBe(false); // Both normalize to true
    });
  });

  describe("NUMBER type comparison", () => {
    it("should return false for identical numbers", () => {
      const oldValue = { raw: 42 };
      const newValue = { raw: 42 };

      const result = compareCustomFieldValues(oldValue, newValue, "NUMBER");
      expect(result).toBe(false);
    });

    it("should return true for different numbers", () => {
      const oldValue = { raw: 42 };
      const newValue = { raw: 43 };

      const result = compareCustomFieldValues(oldValue, newValue, "NUMBER");
      expect(result).toBe(true);
    });

    it("should handle string number conversion", () => {
      const oldValue = { raw: "42" };
      const newValue = { raw: "42.0" };

      const result = compareCustomFieldValues(oldValue, newValue, "NUMBER");
      expect(result).toBe(false); // Both convert to 42
    });

    it("should return true for string vs number", () => {
      const oldValue = { raw: "42" };
      const newValue = { raw: "43" };

      const result = compareCustomFieldValues(oldValue, newValue, "NUMBER");
      expect(result).toBe(true);
    });
  });

  describe("TEXT/default type comparison", () => {
    it("should return false for identical objects", () => {
      const value = { raw: "text", display: "Text" };
      const oldValue = value;
      const newValue = value;

      const result = compareCustomFieldValues(oldValue, newValue, "TEXT");
      expect(result).toBe(false);
    });

    it("should return true for different objects with same raw value but different structure", () => {
      const oldValue = { raw: "text" };
      const newValue = { raw: "text", display: "Text" };

      const result = compareCustomFieldValues(oldValue, newValue, "TEXT");
      expect(result).toBe(true);
    });

    it("should return true for different raw values", () => {
      const oldValue = { raw: "old text" };
      const newValue = { raw: "new text" };

      const result = compareCustomFieldValues(oldValue, newValue, "TEXT");
      expect(result).toBe(true);
    });
  });
});

describe("planCustomFieldValueWrites", () => {
  const stored = [
    { id: "val-a", customFieldId: "cf-a", value: { raw: "a", valueText: "a" } },
    { id: "val-b", customFieldId: "cf-b", value: { raw: "b" } },
  ];

  it("creates a value for a field with no stored row", () => {
    expect(
      planCustomFieldValueWrites(stored, [
        { id: "cf-new", value: { raw: "n" } },
      ])
    ).toEqual({
      toCreate: [{ customFieldId: "cf-new", value: { raw: "n" } }],
      toUpdate: [],
      toRemoveFieldIds: [],
    });
  });

  it("updates a stored row only when its value differs", () => {
    expect(
      planCustomFieldValueWrites(stored, [
        { id: "cf-a", value: { valueText: "a", raw: "a" } },
        { id: "cf-b", value: { raw: "changed" } },
      ])
    ).toEqual({
      toCreate: [],
      toUpdate: [{ valueId: "val-b", value: { raw: "changed" } }],
      toRemoveFieldIds: [],
    });
  });

  it("updates when only a part other than raw changed", () => {
    expect(
      planCustomFieldValueWrites(stored, [
        { id: "cf-a", value: { raw: "a", valueText: "A" } },
      ]).toUpdate
    ).toEqual([{ valueId: "val-a", value: { raw: "a", valueText: "A" } }]);
  });

  it.each([
    ["first", "old", "new", "val-first"],
    ["second", "new", "old", "val-second"],
  ])(
    "updates a duplicate row that differs when it is the %s one",
    (_position, firstValue, secondValue, staleRowId) => {
      expect(
        planCustomFieldValueWrites(
          [
            {
              id: "val-first",
              customFieldId: "cf-dup",
              value: { raw: firstValue },
            },
            {
              id: "val-second",
              customFieldId: "cf-dup",
              value: { raw: secondValue },
            },
          ],
          [{ id: "cf-dup", value: { raw: "new" } }]
        ).toUpdate
      ).toEqual([{ valueId: staleRowId, value: { raw: "new" } }]);
    }
  );

  it("removes a cleared field only when it has a stored row", () => {
    expect(
      planCustomFieldValueWrites(stored, [
        { id: "cf-b", value: null },
        { id: "cf-never-set", value: null },
      ])
    ).toEqual({ toCreate: [], toUpdate: [], toRemoveFieldIds: ["cf-b"] });
  });
});

describe("detectPotentialChanges", () => {
  it("should detect no changes when arrays are empty", () => {
    const result = detectPotentialChanges([], []);
    expect(result).toEqual([]);
  });

  it("should detect first time value setting", () => {
    const existingValues: any[] = [];
    const formValues = [{ id: "field1", value: { raw: "new value" } }];

    const result = detectPotentialChanges(existingValues, formValues);
    expect(result).toEqual([{ fieldId: "field1", hasChange: true }]);
  });

  it("should detect value removal", () => {
    const existingValues = [
      {
        id: "value1",
        customFieldId: "field1",
        value: { raw: "existing" },
      },
    ];
    const formValues = [{ id: "field1", value: null }];

    const result = detectPotentialChanges(existingValues, formValues);
    expect(result).toEqual([{ fieldId: "field1", hasChange: true }]);
  });

  it("should detect value changes", () => {
    const existingValues = [
      {
        id: "value1",
        customFieldId: "field1",
        value: { raw: "old value" },
      },
    ];
    const formValues = [{ id: "field1", value: { raw: "new value" } }];

    const result = detectPotentialChanges(existingValues, formValues);
    expect(result).toEqual([{ fieldId: "field1", hasChange: true }]);
  });

  it("should not detect changes when values are identical", () => {
    const existingValues = [
      {
        id: "value1",
        customFieldId: "field1",
        value: { raw: "same value" },
      },
    ];
    const formValues = [{ id: "field1", value: { raw: "same value" } }];

    const result = detectPotentialChanges(existingValues, formValues);
    expect(result).toEqual([]);
  });

  it("should handle multiple fields with mixed changes", () => {
    const existingValues = [
      { id: "value1", customFieldId: "field1", value: { raw: "old" } },
      { id: "value2", customFieldId: "field2", value: { raw: "same" } },
    ];
    const formValues = [
      { id: "field1", value: { raw: "new" } }, // Changed
      { id: "field2", value: { raw: "same" } }, // No change
      { id: "field3", value: { raw: "first time" } }, // New
    ];

    const result = detectPotentialChanges(existingValues, formValues);
    expect(result).toEqual([
      { fieldId: "field1", hasChange: true },
      { fieldId: "field3", hasChange: true },
    ]);
  });
});

describe("detectCustomFieldChanges", () => {
  const mockCustomFields = [
    { id: "field1", name: "Serial Number", type: "TEXT" as CustomFieldType },
    { id: "field2", name: "Purchase Date", type: "DATE" as CustomFieldType },
    { id: "field3", name: "Is Active", type: "BOOLEAN" as CustomFieldType },
  ];

  it("should detect first time field setting", () => {
    const existingValues: any[] = [];
    const formValues = [{ id: "field1", value: { raw: "SN123456" } }];

    const result = detectCustomFieldChanges(
      existingValues,
      formValues,
      mockCustomFields
    );

    expect(result).toEqual([
      {
        customFieldName: "Serial Number",
        previousValue: null,
        newValue: "SN123456",
        isFirstTimeSet: true,
      },
    ]);
  });

  it("should detect field value removal", () => {
    const existingValues = [
      {
        id: "value1",
        customFieldId: "field1",
        value: { raw: "SN123456" },
        customField: {
          id: "field1",
          name: "Serial Number",
          type: "TEXT" as CustomFieldType,
        },
      },
    ];
    const formValues = [{ id: "field1", value: null }];

    const result = detectCustomFieldChanges(
      existingValues,
      formValues,
      mockCustomFields
    );

    expect(result).toEqual([
      {
        customFieldName: "Serial Number",
        previousValue: "SN123456",
        newValue: null,
        isFirstTimeSet: false,
      },
    ]);
  });

  it("should detect field value changes", () => {
    const existingValues = [
      {
        id: "value1",
        customFieldId: "field1",
        value: { raw: "SN123456" },
        customField: {
          id: "field1",
          name: "Serial Number",
          type: "TEXT" as CustomFieldType,
        },
      },
    ];
    const formValues = [{ id: "field1", value: { raw: "SN789012" } }];

    const result = detectCustomFieldChanges(
      existingValues,
      formValues,
      mockCustomFields
    );

    expect(result).toEqual([
      {
        customFieldName: "Serial Number",
        previousValue: "SN123456",
        newValue: "SN789012",
        isFirstTimeSet: false,
      },
    ]);
  });

  it("should not detect changes when values are identical", () => {
    const existingValues = [
      {
        id: "value1",
        customFieldId: "field1",
        value: { raw: "SN123456" },
        customField: {
          id: "field1",
          name: "Serial Number",
          type: "TEXT" as CustomFieldType,
        },
      },
    ];
    const formValues = [{ id: "field1", value: { raw: "SN123456" } }];

    const result = detectCustomFieldChanges(
      existingValues,
      formValues,
      mockCustomFields
    );

    expect(result).toEqual([]);
  });

  it("should skip fields not found in custom field definitions", () => {
    const existingValues: any[] = [];
    const formValues = [{ id: "unknown-field", value: { raw: "value" } }];

    const result = detectCustomFieldChanges(
      existingValues,
      formValues,
      mockCustomFields
    );

    expect(result).toEqual([]);
  });

  it("should handle multiple field changes correctly", () => {
    const existingValues = [
      {
        id: "value1",
        customFieldId: "field1",
        value: { raw: "SN123456" },
        customField: {
          id: "field1",
          name: "Serial Number",
          type: "TEXT" as CustomFieldType,
        },
      },
      {
        id: "value2",
        customFieldId: "field2",
        value: { raw: "2024-01-15" },
        customField: {
          id: "field2",
          name: "Purchase Date",
          type: "DATE" as CustomFieldType,
        },
      },
    ];
    const formValues = [
      { id: "field1", value: { raw: "SN789012" } }, // Changed
      { id: "field2", value: { raw: "2024-01-15" } }, // No change
      { id: "field3", value: { raw: true } }, // New field
    ];

    const result = detectCustomFieldChanges(
      existingValues,
      formValues,
      mockCustomFields
    );

    expect(result).toEqual([
      {
        customFieldName: "Serial Number",
        previousValue: "SN123456",
        newValue: "SN789012",
        isFirstTimeSet: false,
      },
      {
        customFieldName: "Is Active",
        previousValue: null,
        newValue: "true",
        isFirstTimeSet: true,
      },
    ]);
  });
});

describe("getCustomFieldUpdateNoteContent", () => {
  it("should generate note for first time field setting", () => {
    const result = getCustomFieldUpdateNoteContent({
      customFieldName: "Serial Number",
      previousValue: null,
      newValue: "SN123456",
      userId: "user-123",
      firstName: "John",
      lastName: "Doe",
      isFirstTimeSet: true,
    });

    expect(result).toBe(
      '{% link to="/settings/team/users/user-123" text="John Doe" /%} set {% name text="Serial Number" /%} to {% name text="SN123456" chips=true /%}.'
    );
  });

  it("should generate note for field value update", () => {
    const result = getCustomFieldUpdateNoteContent({
      customFieldName: "Warranty Status",
      previousValue: "Active",
      newValue: "Expired",
      userId: "user-456",
      firstName: "Jane",
      lastName: "Smith",
      isFirstTimeSet: false,
    });

    expect(result).toBe(
      '{% link to="/settings/team/users/user-456" text="Jane Smith" /%} updated {% name text="Warranty Status" /%} from {% name text="Active" chips=true /%} to {% name text="Expired" chips=true /%}.'
    );
  });

  it("should generate note for field value removal", () => {
    const result = getCustomFieldUpdateNoteContent({
      customFieldName: "Purchase Order",
      previousValue: "PO-2024-001",
      newValue: null,
      userId: "user-789",
      firstName: "Bob",
      lastName: "Johnson",
      isFirstTimeSet: false,
    });

    expect(result).toBe(
      '{% link to="/settings/team/users/user-789" text="Bob Johnson" /%} removed {% name text="Purchase Order" /%} value {% name text="PO-2024-001" chips=true /%}.'
    );
  });

  it("should handle names with extra whitespace", () => {
    const result = getCustomFieldUpdateNoteContent({
      customFieldName: "Serial Number",
      previousValue: null,
      newValue: "SN123456",
      userId: "user-123",
      firstName: "  John  ",
      lastName: "  Doe  ",
      isFirstTimeSet: true,
    });

    expect(result).toBe(
      '{% link to="/settings/team/users/user-123" text="John Doe" /%} set {% name text="Serial Number" /%} to {% name text="SN123456" chips=true /%}.'
    );
  });

  it("should return empty string for invalid scenarios", () => {
    const result = getCustomFieldUpdateNoteContent({
      customFieldName: "Serial Number",
      previousValue: null,
      newValue: null,
      userId: "user-123",
      firstName: "John",
      lastName: "Doe",
      isFirstTimeSet: false,
    });

    expect(result).toBe("");
  });

  it("keeps URL-shaped field names and values inside name tags", () => {
    const content = getCustomFieldUpdateNoteContent({
      customFieldName: URL_SHAPED_VALUE,
      previousValue: URL_SHAPED_VALUE,
      newValue: "Expired",
      userId: "user-456",
      firstName: "Jane",
      lastName: "Smith",
      isFirstTimeSet: false,
    });

    expectValueOnlyInTag(content, URL_SHAPED_VALUE, ["name"]);
    // The field name never shows chips; the value does.
    expect(content).toContain(`{% name text="${URL_SHAPED_VALUE}" /%}`);
    expect(content).toContain(
      `{% name text="${URL_SHAPED_VALUE}" chips=true /%}`
    );
  });

  it("should handle missing new value for first time set", () => {
    const result = getCustomFieldUpdateNoteContent({
      customFieldName: "Serial Number",
      previousValue: null,
      newValue: null,
      userId: "user-123",
      firstName: "John",
      lastName: "Doe",
      isFirstTimeSet: true,
    });

    expect(result).toBe("");
  });
});

describe("detectCustomFieldChanges - Display Value Formatting", () => {
  const mockCustomFields = [
    { id: "field1", name: "Is Active", type: "BOOLEAN" as CustomFieldType },
    {
      id: "field2",
      name: "Description",
      type: "MULTILINE_TEXT" as CustomFieldType,
    },
  ];

  it("should properly format boolean values in notes", () => {
    const existingValues = [
      {
        id: "value1",
        customFieldId: "field1",
        value: { valueBoolean: true, raw: true },
        customField: {
          id: "field1",
          name: "Is Active",
          type: "BOOLEAN" as CustomFieldType,
        },
      },
    ];
    const formValues = [
      { id: "field1", value: { valueBoolean: false, raw: false } },
    ];

    const result = detectCustomFieldChanges(
      existingValues,
      formValues,
      mockCustomFields
    );

    expect(result).toEqual([
      {
        customFieldName: "Is Active",
        previousValue: "Yes",
        newValue: "No",
        isFirstTimeSet: false,
      },
    ]);
  });

  it("should handle multi-line text fields without [object Object]", () => {
    const existingValues = [
      {
        id: "value1",
        customFieldId: "field2",
        value: { valueMultiLineText: true, raw: "Old markdown content" },
        customField: {
          id: "field2",
          name: "Description",
          type: "MULTILINE_TEXT" as CustomFieldType,
        },
      },
    ];
    const formValues = [
      {
        id: "field2",
        value: { valueMultiLineText: true, raw: "New markdown content" },
      },
    ];

    const result = detectCustomFieldChanges(
      existingValues,
      formValues,
      mockCustomFields
    );

    expect(result).toEqual([
      {
        customFieldName: "Description",
        previousValue: "Old markdown content",
        newValue: "New markdown content",
        isFirstTimeSet: false,
      },
    ]);
  });
});

describe("getLocationUpdateNoteContent", () => {
  const userArgs = {
    userId: "u1",
    firstName: "Alex",
    lastName: "Doe",
  };
  const officeA = { id: "loc-a", name: "Office A" };
  const officeB = { id: "loc-b", name: "Office B" };

  describe("INDIVIDUAL phrasing (unchanged)", () => {
    it("renders the original 'set the location' phrasing without a count", () => {
      const result = getLocationUpdateNoteContent({
        ...userArgs,
        currentLocation: null,
        newLocation: officeA,
        type: AssetType.INDIVIDUAL,
      });

      expect(result).toContain("set the location to");
      expect(result).toContain("Office A");
      expect(result).not.toMatch(/\d+\s+units?/);
    });

    it("renders the original 'updated the location from … to …' phrasing", () => {
      const result = getLocationUpdateNoteContent({
        ...userArgs,
        currentLocation: officeA,
        newLocation: officeB,
        type: AssetType.INDIVIDUAL,
      });

      expect(result).toContain("updated the location from");
      expect(result).toContain("Office A");
      expect(result).toContain("Office B");
      expect(result).not.toMatch(/\d+\s+units?/);
    });

    it("renders the original 'removed the asset from location' phrasing", () => {
      const result = getLocationUpdateNoteContent({
        ...userArgs,
        currentLocation: officeA,
        newLocation: null,
        isRemoving: true,
        type: AssetType.INDIVIDUAL,
      });

      expect(result).toContain("removed the asset from location");
      expect(result).toContain("Office A");
      expect(result).not.toMatch(/\d+\s+units?/);
    });

    it("falls back to the original phrasing when type/quantity are omitted (back-compat)", () => {
      const result = getLocationUpdateNoteContent({
        ...userArgs,
        currentLocation: null,
        newLocation: officeA,
      });

      expect(result).toContain("set the location to");
      expect(result).not.toMatch(/\d+\s+units?/);
    });
  });

  describe("QUANTITY_TRACKED phrasing (units)", () => {
    it("renders 'placed N units at L' when setting a first location", () => {
      const result = getLocationUpdateNoteContent({
        ...userArgs,
        currentLocation: null,
        newLocation: officeA,
        type: AssetType.QUANTITY_TRACKED,
        quantity: 50,
      });

      expect(result).toContain("placed 50 units at");
      expect(result).toContain("Office A");
      expect(result).not.toContain("set the location");
    });

    it("renders 'moved N units from A to B' when changing locations", () => {
      const result = getLocationUpdateNoteContent({
        ...userArgs,
        currentLocation: officeA,
        newLocation: officeB,
        type: AssetType.QUANTITY_TRACKED,
        quantity: 50,
      });

      expect(result).toContain("moved 50 units from");
      expect(result).toContain("Office A");
      expect(result).toContain("Office B");
      expect(result).not.toContain("updated the location");
    });

    it("renders 'removed N units from L' when unplacing", () => {
      const result = getLocationUpdateNoteContent({
        ...userArgs,
        currentLocation: officeA,
        newLocation: null,
        isRemoving: true,
        type: AssetType.QUANTITY_TRACKED,
        quantity: 50,
      });

      expect(result).toContain("removed 50 units from");
      expect(result).toContain("Office A");
      expect(result).not.toContain("removed the asset from location");
    });

    it("uses the asset's unitOfMeasure label when supplied", () => {
      const result = getLocationUpdateNoteContent({
        ...userArgs,
        currentLocation: null,
        newLocation: officeA,
        type: AssetType.QUANTITY_TRACKED,
        unitOfMeasure: "boxes",
        quantity: 12,
      });

      expect(result).toContain("placed 12 boxes at");
    });

    it("falls back to original phrasing when quantity is missing for qty-tracked", () => {
      const result = getLocationUpdateNoteContent({
        ...userArgs,
        currentLocation: null,
        newLocation: officeA,
        type: AssetType.QUANTITY_TRACKED,
        quantity: null,
      });

      // formatUnitCount returns null for null qty → original phrasing
      expect(result).toContain("set the location to");
      expect(result).not.toMatch(/\d+\s+units?/);
    });
  });
});

describe("getKitLocationUpdateNoteContent", () => {
  const userArgs = {
    userId: "u1",
    firstName: "Alex",
    lastName: "Doe",
  };
  const officeA = { id: "loc-a", name: "Office A" };

  it("appends the kit-assignment suffix to the original INDIVIDUAL phrase", () => {
    const result = getKitLocationUpdateNoteContent({
      ...userArgs,
      currentLocation: null,
      newLocation: officeA,
      isRemoving: false,
      type: AssetType.INDIVIDUAL,
    });

    expect(result).toContain("set the location to");
    expect(result).toContain("Office A");
    expect(result.endsWith("via parent kit assignment.")).toBe(true);
    expect(result).not.toMatch(/\d+\s+units?/);
  });

  it("appends the kit-removal suffix to the original INDIVIDUAL phrase", () => {
    const result = getKitLocationUpdateNoteContent({
      ...userArgs,
      currentLocation: officeA,
      newLocation: null,
      isRemoving: true,
      type: AssetType.INDIVIDUAL,
    });

    expect(result).toContain("removed the asset from location");
    expect(result.endsWith("via parent kit removal.")).toBe(true);
  });

  it("renders 'placed N units at L … via parent kit assignment.' for qty-tracked", () => {
    const result = getKitLocationUpdateNoteContent({
      ...userArgs,
      currentLocation: null,
      newLocation: officeA,
      isRemoving: false,
      type: AssetType.QUANTITY_TRACKED,
      quantity: 50,
    });

    expect(result).toContain("placed 50 units at");
    expect(result).toContain("Office A");
    expect(result.endsWith("via parent kit assignment.")).toBe(true);
  });

  it("renders 'removed N units from L … via parent kit removal.' for qty-tracked", () => {
    const result = getKitLocationUpdateNoteContent({
      ...userArgs,
      currentLocation: officeA,
      newLocation: null,
      isRemoving: true,
      type: AssetType.QUANTITY_TRACKED,
      quantity: 50,
    });

    expect(result).toContain("removed 50 units from");
    expect(result).toContain("Office A");
    expect(result.endsWith("via parent kit removal.")).toBe(true);
  });
});

/**
 * Regression guard for the archived-asset default (issue #382).
 *
 * Archived visibility is enforced by an EXPLICIT per-query filter that defaults
 * to "active" (hide archived) at the list/index chokepoints — deliberately NOT
 * a global Prisma extension. These tests lock that default so a future refactor
 * can't silently flip the chokepoints to leak archived assets into active lists.
 */
describe("getArchivedFilterFromParams", () => {
  it("defaults to 'active' when the archived param is absent", () => {
    expect(getArchivedFilterFromParams(new URLSearchParams())).toBe("active");
  });

  it("defaults to 'active' for an unrecognized archived value", () => {
    expect(
      getArchivedFilterFromParams(new URLSearchParams("archived=bogus"))
    ).toBe("active");
  });

  it("returns 'archived' / 'all' only when explicitly requested", () => {
    expect(
      getArchivedFilterFromParams(new URLSearchParams("archived=archived"))
    ).toBe("archived");
    expect(
      getArchivedFilterFromParams(new URLSearchParams("archived=all"))
    ).toBe("all");
  });
});

describe("applyArchivedFilter", () => {
  it("hides archived assets for the 'active' default (archivedAt: null)", () => {
    const where: Prisma.AssetWhereInput = {};
    applyArchivedFilter(where, "active");
    expect(where.archivedAt).toBeNull();
  });

  it("shows only archived assets for 'archived' (archivedAt: { not: null })", () => {
    const where: Prisma.AssetWhereInput = {};
    applyArchivedFilter(where, "archived");
    expect(where.archivedAt).toEqual({ not: null });
  });

  it("leaves the archived dimension unconstrained for 'all'", () => {
    const where: Prisma.AssetWhereInput = {};
    applyArchivedFilter(where, "all");
    expect(where.archivedAt).toBeUndefined();
  });
});

describe("getAssetsWhereInput archived default", () => {
  it("hides archived assets when there are no search params at all", () => {
    const where = getAssetsWhereInput({
      organizationId: "org-1",
      allowedTeamMemberIds: "all",
    });
    expect(where.archivedAt).toBeNull();
  });

  it("hides archived assets when params exist but 'archived' is unset", () => {
    const where = getAssetsWhereInput({
      organizationId: "org-1",
      currentSearchParams: "category=cat-1",
      allowedTeamMemberIds: "all",
    });
    expect(where.archivedAt).toBeNull();
  });

  it("includes archived assets only when explicitly asked (archived=all)", () => {
    const where = getAssetsWhereInput({
      organizationId: "org-1",
      currentSearchParams: "archived=all",
      allowedTeamMemberIds: "all",
      honorArchivedView: true,
    });
    expect(where.archivedAt).toBeUndefined();
  });

  it("ignores the archived param unless the caller opts in", () => {
    // `?archived=` is raw URL input. A select-all caller that has not proven
    // the member may see archived assets must act on active ones only, or it
    // would touch rows the member was never shown.
    for (const view of ["archived", "all"]) {
      const where = getAssetsWhereInput({
        organizationId: "org-1",
        currentSearchParams: `archived=${view}`,
        allowedTeamMemberIds: "all",
      });
      expect(where.archivedAt).toBeNull();
    }
  });
});

describe("getAssetsWhereInput status filter", () => {
  it("filters by a real asset status", () => {
    const where = getAssetsWhereInput({
      organizationId: "org-1",
      currentSearchParams: "status=IN_CUSTODY",
      allowedTeamMemberIds: "all",
    });
    expect(where.status).toBe("IN_CUSTODY");
  });

  it("selects every out-of-service asset for OUT_OF_SERVICE, never as a status", () => {
    const where = getAssetsWhereInput({
      organizationId: "org-1",
      currentSearchParams: "status=OUT_OF_SERVICE&category=cat-1",
      allowedTeamMemberIds: "all",
    });

    expect(where.status).toBeUndefined();
    expect(where.AND).toEqual([{ outOfServiceAt: { not: null } }]);
    expect(where.categoryId).toEqual({ in: ["cat-1"] });
  });

  it("ignores advanced-mode syntax instead of handing it to Prisma", () => {
    // A stale advanced-mode URL reaching a simple-mode select-all.
    const where = getAssetsWhereInput({
      organizationId: "org-1",
      currentSearchParams: "status=is:AVAILABLE",
      allowedTeamMemberIds: "all",
    });
    expect(where.status).toBeUndefined();
    expect(JSON.stringify(where)).not.toContain("is:AVAILABLE");
  });
});

describe("getAssetsWhereInput filter groups", () => {
  it("ANDs uncategorized, untagged and without-location instead of ORing them", () => {
    const where = getAssetsWhereInput({
      organizationId: "org-1",
      currentSearchParams:
        "category=uncategorized&tag=untagged&location=without-location",
      allowedTeamMemberIds: "all",
    });

    // One group per filter, each holding its own options.
    expect(where.OR).toBeUndefined();
    expect(where.AND).toEqual([
      {
        OR: [{ categoryId: { in: ["uncategorized"] } }, { categoryId: null }],
      },
      {
        OR: [
          { tags: { some: { id: { in: ["untagged"] } } } },
          { tags: { none: {} } },
        ],
      },
      {
        OR: [
          {
            assetLocations: {
              some: { locationId: { in: ["without-location"] } },
            },
          },
          { assetLocations: { none: {} } },
        ],
      },
    ]);
  });

  it("keeps the custodian filter a group of its own next to the tag filter", () => {
    const where = getAssetsWhereInput({
      organizationId: "org-1",
      currentSearchParams: "tag=untagged&teamMember=tm-1",
      allowedTeamMemberIds: "all",
    });

    expect(where.OR).toBeUndefined();
    const groups = where.AND as Prisma.AssetWhereInput[];
    expect(groups).toHaveLength(2);
    expect(groups[1].OR).toContainEqual({
      custody: { some: { teamMemberId: { in: ["tm-1"] } } },
    });
  });

  it("counts a booking custodian only while the booking is out", () => {
    const where = getAssetsWhereInput({
      organizationId: "org-1",
      currentSearchParams: "teamMember=tm-1",
      allowedTeamMemberIds: "all",
    });

    const [custodianGroup] = where.AND as Prisma.AssetWhereInput[];
    const bookingBranches = (custodianGroup.OR ?? []).filter(
      (clause) => clause.bookingAssets
    );
    expect(bookingBranches).toHaveLength(2);
    for (const branch of bookingBranches) {
      expect(branch.bookingAssets?.some?.booking?.status).toEqual({
        in: ["ONGOING", "OVERDUE"],
      });
    }
  });
});

describe("andAssetWhere", () => {
  const clause: Prisma.AssetWhereInput = { categoryId: null };

  it("starts an AND list when there is none", () => {
    const where: Prisma.AssetWhereInput = { organizationId: "org-1" };
    andAssetWhere(where, clause);
    expect(where).toEqual({ organizationId: "org-1", AND: [clause] });
  });

  it("appends to an existing AND list", () => {
    const first: Prisma.AssetWhereInput = { tags: { none: {} } };
    const where: Prisma.AssetWhereInput = { AND: [first] };
    andAssetWhere(where, clause);
    expect(where.AND).toEqual([first, clause]);
  });

  it("keeps a single AND object when it adds to it", () => {
    const first: Prisma.AssetWhereInput = { tags: { none: {} } };
    const where: Prisma.AssetWhereInput = { AND: first };
    andAssetWhere(where, clause);
    expect(where.AND).toEqual([first, clause]);
  });
});

describe("getInitialPlacementNoteContent", () => {
  /** The name-bearing subset both create routes pass through from `asset.user`. */
  const user = {
    id: "u1",
    firstName: "Alex",
    lastName: "Doe",
    displayName: null as string | null,
  };

  it("returns null when the asset was created without a location", () => {
    // Both routes branch on this, so a wrong answer here means either a missing
    // placement note or a note about a location the asset does not have.
    expect(
      getInitialPlacementNoteContent({
        user,
        type: AssetType.INDIVIDUAL,
        unitOfMeasure: null,
        assetLocations: [],
      })
    ).toBeNull();
  });

  it("returns null when the pivot row carries no location", () => {
    expect(
      getInitialPlacementNoteContent({
        user,
        type: AssetType.INDIVIDUAL,
        unitOfMeasure: null,
        assetLocations: [{ quantity: 1, location: null }],
      })
    ).toBeNull();
  });

  it("names the primary location for an INDIVIDUAL asset, without a count", () => {
    const result = getInitialPlacementNoteContent({
      user,
      type: AssetType.INDIVIDUAL,
      unitOfMeasure: null,
      assetLocations: [
        { quantity: 1, location: { id: "loc-a", name: "Office A" } },
      ],
    });

    expect(result).toContain("set the location to");
    expect(result).toContain("Office A");
  });

  it("counts the pivot row's units for a QUANTITY_TRACKED asset", () => {
    // The multiplier is `AssetLocation.quantity` (units placed here), NOT
    // `Asset.quantity` — the surface-specific quantity this helper must use.
    const result = getInitialPlacementNoteContent({
      user,
      type: AssetType.QUANTITY_TRACKED,
      unitOfMeasure: "boxes",
      assetLocations: [
        { quantity: 50, location: { id: "loc-a", name: "Office A" } },
      ],
    });

    expect(result).toContain("placed 50 boxes at");
    expect(result).toContain("Office A");
  });

  it("names the actor by displayName when they have one", () => {
    // The drift this extraction exists to prevent: the `displayName` argument is
    // optional, so a duplicated mapping could silently fall back to first+last
    // on one route and rename the user relative to every other surface.
    const result = getInitialPlacementNoteContent({
      user: { ...user, displayName: "Dr. Smith" },
      type: AssetType.INDIVIDUAL,
      unitOfMeasure: null,
      assetLocations: [
        { quantity: 1, location: { id: "loc-a", name: "Office A" } },
      ],
    });

    expect(result).toContain('text="Dr. Smith"');
    expect(result).not.toContain("Alex Doe");
  });
});

describe("getAssetsWhereInput: lowStockOnly", () => {
  it("narrows simple-mode select-all to assets at or below their minimum, beside other filters", () => {
    const where = getAssetsWhereInput({
      organizationId: "org-1",
      currentSearchParams: "lowStockOnly=true&status=AVAILABLE",
      allowedTeamMemberIds: "all",
    });

    expect(where.organizationId).toBe("org-1");
    expect(where.AND).toEqual([
      {
        type: "QUANTITY_TRACKED",
        minQuantity: { not: null },
        quantity: { lte: expect.anything() },
      },
      // The status filter still applies alongside it.
      {
        outOfServiceAt: null,
        OR: [
          { type: "INDIVIDUAL", status: "AVAILABLE" },
          { type: "QUANTITY_TRACKED" },
        ],
      },
    ]);
  });

  it("adds nothing without the param", () => {
    const where = getAssetsWhereInput({
      organizationId: "org-1",
      currentSearchParams: "status=AVAILABLE",
      allowedTeamMemberIds: "all",
    });

    expect(where.AND).toEqual([
      {
        outOfServiceAt: null,
        OR: [
          { type: "INDIVIDUAL", status: "AVAILABLE" },
          { type: "QUANTITY_TRACKED" },
        ],
      },
    ]);
  });
});
