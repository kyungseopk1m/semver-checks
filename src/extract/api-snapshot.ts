export interface SerializedType {
  text: string;
}

export interface ApiParameter {
  name: string;
  type: SerializedType;
  isOptional: boolean;
  isRest: boolean;
  // Required positions in a rest tuple. Arrays and optional-only tuples accept zero.
  restMinLength?: number;
  stringOrBuffer?: true;
  readonlyTuple?: boolean;
  restNulls?: { null: boolean; undefined: boolean };
  callbackReads?: Array<{ callback: string; position: number; field: string; values: string[] }>;
  projection?: { optional: string[]; defined: string[] };
}

export interface ApiTypeParameter {
  name: string;
  constraint?: SerializedType;
  primitiveConstraint?: true;
  // Results for explicit type arguments, keyed by the argument list.
  constraintChecks?: Record<string, boolean>;
  hasDefault: boolean;
  // Serialized text of the default type argument, when one is declared
  // (`<T = string>`). Changing or removing a default is breaking for consumers
  // that rely on the default, so the text must be captured, not just `hasDefault`.
  default?: SerializedType;
}

export interface ApiFunctionSignature {
  // Results for the entire overload set, stored on the leading signature.
  callResults?: Record<string, string>;
  parameters: ApiParameter[];
  returnType: SerializedType;
  // The checker otherwise erases narrowing to boolean or void.
  predicate?: {
    subject: number | 'this';
    asserts: boolean;
    target?: string;
    union?: Array<{ text: string; independent: boolean }>;
  };
  typeParameters: ApiTypeParameter[];
  // A call on its own, without the callable constant that holds the function, is rejected.
  needsReceiver?: true;
}

export interface ApiFunctionSymbol {
  kind: 'function';
  name: string;
  signatures: ApiFunctionSignature[];
  // Members can exist without being listed: a package behind the declaration did not
  // resolve, or an index signature answers for any name. Set on callable constants.
  openEnded?: true;
  // A readonly property of a callable constant.
  isReadonly?: true;
  // What its setter takes, when that may be less than its getter returns.
  narrowWrite?: string;
  // Listed from the type of a callable constant, not from a namespace.
  ofConstant?: true;
  // See `valueExport` on ApiClassSymbol.
  valueExport?: true;
}

export interface ApiInterfaceProperty {
  name: string;
  type: SerializedType;
  // Write (setter) type of a get/set accessor pair when it differs from the
  // read (getter) type; absent for plain properties and matched accessors.
  writeType?: SerializedType;
  isOptional: boolean;
  isReadonly: boolean;
}

export interface ApiInterfaceMethod {
  name: string;
  signatures: ApiFunctionSignature[];
  isOptional: boolean;
}

export interface ApiIndexSignature {
  // The key type as written (`string`, `number`, or `symbol`).
  keyType: string;
  valueType: SerializedType;
  isReadonly: boolean;
}

export interface ApiInterfaceSymbol {
  primitiveReads?: Array<{ name: string; primitive?: 'number' | 'string' | 'boolean'; extra?: 'array' | 'function' }>;
  kind: 'interface';
  name: string;
  properties: ApiInterfaceProperty[];
  methods: ApiInterfaceMethod[];
  typeParameters: ApiTypeParameter[];
  // Call signatures (`(x: string): string`), construct signatures
  // (`new (x: string): Foo`), and index signatures (`[k: string]: V`) are part
  // of the public interface shape, so a change to any of them is breaking.
  // Optional for backward compatibility with snapshots produced before 0.6.0.
  callSignatures?: ApiFunctionSignature[];
  constructSignatures?: ApiFunctionSignature[];
  indexSignatures?: ApiIndexSignature[];
  // `extends` heritage clause text(s), e.g. `["Base", "Other<T>"]`. Inherited
  // members are not flattened into `properties`/`methods`, so this records that
  // the interface's full shape is larger than its own members. Two consumers:
  // deciding whether a type-alias <-> interface conversion is truly shape-equal,
  // and diffing the clause itself (a dropped or swapped base moves no own-member).
  // Checker-resolved text, like every other type text here, so it is already
  // canonical; `heritageComparisonKey` in the classifier adds only what is specific
  // to a list of bases (set semantics and the container's alpha-rename).
  // Optional for backward compatibility with snapshots produced before 0.6.1;
  // absent is "unknown", not "no bases", and the diff skips the comparison.
  heritage?: string[];
  // Names from every block of a merged interface but the first declaration.
  mergedMembers?: string[];
  // Names that `declare module` blocks add in other files. Consumers see them only when
  // they load those files.
  augmentedMembers?: string[];
  // Names the bases contribute, whether or not the package exports them. Absent for
  // older snapshots, without a base and when a base did not resolve.
  inheritedMembers?: string[];
  // True when nothing exported under this name is a value: no class, function,
  // variable, enum or instantiated namespace merged with it. Absent is "a value
  // shares the name, or unknown" (snapshots before 0.16.0). See `typeOnly` on
  // ApiTypeAliasSymbol.
  typeOnly?: true;
}

// The member set of an object-literal type (`{ a: string; f(): void }`), shared
// by interfaces and by object-literal type aliases. Capturing it lets a
// `type X = { ... }` alias be diffed member-by-member like an interface instead
// of comparing the whole serialized text, so an added required property is a
// proven `required-property-added` rather than an opaque `type-alias-changed`.
export interface ApiObjectMembers {
  properties: ApiInterfaceProperty[];
  methods: ApiInterfaceMethod[];
  callSignatures: ApiFunctionSignature[];
  constructSignatures: ApiFunctionSignature[];
  indexSignatures: ApiIndexSignature[];
}

export interface ApiTypeAliasSymbol {
  kind: 'type-alias';
  name: string;
  type: SerializedType;
  typeParameters: ApiTypeParameter[];
  // Present only when the alias is a bare object-literal type (`type X = { ... }`).
  // Absent for non-object aliases (union / conditional / mapped / intersection /
  // function type) and for snapshots produced before 0.7.0. When both the old and
  // new alias carry it, the classifier decomposes the alias into its members.
  objectMembers?: ApiObjectMembers;
  // Primitive values accepted by a concrete union in its original project.
  unionPrimitives?: string[];
  // True when nothing exported under this name is a value. Only the first
  // declaration of a merged name is read, so a `type Foo` written above a
  // `const Foo` extracts as a type alias while the value is still there; this is
  // what tells that apart from a value that was really replaced by a type.
  typeOnly?: true;
}

export interface ApiEnumMember {
  name: string;
  value?: string | number;
}

export interface ApiEnumSymbol {
  kind: 'enum';
  name: string;
  members: ApiEnumMember[];
  // See `valueExport` on ApiClassSymbol.
  valueExport?: true;
}

export interface ApiClassSymbol {
  kind: 'class';
  name: string;
  // True when every link of the export path is a value export, so a consumer
  // can write `new C()`. A class behind `export type { C }` is a type to its
  // consumers. Absent is "type-only, or not traced": any program holding an
  // `export type *`, and snapshots before 0.16.0.
  valueExport?: true;
  // Explicitly type-only, distinct from an untraced value export.
  typeOnly?: true;
  constructorSignatures: ApiFunctionSignature[];
  // Absent for snapshots produced before this field existed; the classifier
  // treats a missing value as 'public' (an implicit constructor, or one with
  // no explicit access modifier, is callable from outside the class).
  constructorVisibility?: 'public' | 'protected' | 'private';
  // True only when the constructor genuinely could not be determined: no
  // explicit constructor on this class AND it has a heritage clause
  // (`extends`), in any form. `constructorSignatures`/`constructorVisibility`
  // are still populated with a placeholder in this case, but the classifier
  // must not compare them — see classifyClassChanges. Absent (not `false`)
  // both for a snapshot predating this field and for a class whose
  // constructor WAS determined, so an old snapshot compares exactly as it did
  // before this field existed rather than being newly treated as unknown.
  constructorUnknown?: boolean;
  // `isOptional` is absent for snapshots before 0.19.0.
  methods: Array<{ name: string; signatures: ApiFunctionSignature[]; isStatic: boolean; isOptional?: boolean }>;
  // Contributed by an interface merged into the class.
  callSignatures?: ApiFunctionSignature[];
  constructSignatures?: ApiFunctionSignature[];
  indexSignatures?: ApiIndexSignature[];
  // `writeType` is the write (setter) type of a get/set accessor pair when it
  // differs from the read (getter) type — a `set`-only narrowing is breaking on
  // the write side even though the read type is unchanged. Absent for plain
  // fields and for accessors whose get/set types match.
  properties: Array<{ name: string; type: SerializedType; writeType?: SerializedType; isOptional: boolean; isReadonly: boolean; isStatic: boolean }>;
  typeParameters: ApiTypeParameter[];
  // `extends Base` heritage, recorded for the same reason as an interface's (see
  // `ApiInterfaceSymbol.heritage`): inherited members are not flattened into
  // `properties`/`methods`, so a base is the only record that the class's shape is
  // larger than its own members. A class carries at most one, kept as a list so the
  // classifier's base resolution reads a class and an interface the same way.
  // Checker-resolved text like the interface field, so `extends Base<string>` is the
  // instance type; a base with no declaration to resolve (a mixin call) serializes to
  // `any` and simply resolves to nothing, which is what it did before this field.
  // Optional for backward compatibility with snapshots produced before it existed;
  // absent is "unknown", not "no bases".
  heritage?: string[];
  // Simple base identifier written without arguments, before the checker
  // expands defaults. Used only when the opposite base could not resolve.
  implicitBase?: string;
  // Public instance names contributed by the resolved base, including indirect
  // ancestors. Absent for unresolved bases and older snapshots.
  inheritedMembers?: string[];
  // Names from every block of a merged interface but the first declaration.
  mergedMembers?: string[];
  // Names that `declare module` blocks add in other files. Consumers see them only when
  // they load those files.
  augmentedMembers?: string[];
  // True when the class declares a private or protected instance member (`#x`
  // included). TypeScript compares such a class nominally: an object literal with
  // every public member still cannot be assigned where the class type is expected,
  // so no consumer can implement it by hand. The members themselves are not public
  // surface and stay out of this snapshot, which is why their existence is recorded
  // as a flag. Static members do not count (a structural implementation is checked
  // against the instance type), nor does the constructor's own visibility, which
  // stops `new` rather than assignment. Absent both for a snapshot predating the
  // field and for a class that has no such member.
  hasNonPublicMembers?: boolean;
  // True when the class's instance type carries a string or number index signature.
  // `getMembers()` does not surface a class index signature at all, so this is read
  // off the checker; only its existence is recorded, because the one question asked
  // of it is whether dropping this class as a base takes an index signature with it
  // (an interface extending it inherits one, and members cannot be checked by name).
  // Absent both for a snapshot predating the field and for a class that has none,
  // and the classifier tells those apart by comparing against `false`.
  hasIndexSignature?: boolean;
  isAbstract?: boolean;
  // Names a subclass has to implement, inherited ones included. Like the list
  // below, absent for older snapshots and when a base did not resolve.
  abstractMembers?: string[];
  // Names visible to subclasses only, inherited ones included.
  protectedMembers?: string[];
  protectedStaticMembers?: string[];
}

export interface ApiVariableSymbol {
  objectKeys?: string[];
  objectReads?: Array<{ key: string; state: 'free' | 'incompatible' | 'optional' }>;
  kind: 'variable';
  name: string;
  type: SerializedType;
  // A readonly property of a callable constant.
  isReadonly?: true;
  // What its setter takes, when that may be less than its getter returns.
  narrowWrite?: string;
  // Listed from the type of a callable constant, not from a namespace.
  ofConstant?: true;
  // A property that a callable constant gets from a dependency's types, listed by name
  // only: a comparison can find the dependency installed on one side only.
  external?: true;
  // An export that could not be read, mostly because its source did not resolve.
  unresolved?: true;
  // See `openEnded` on ApiFunctionSymbol.
  openEnded?: true;
  // See `valueExport` on ApiClassSymbol.
  valueExport?: true;
}

// Paths join names with a dot and mark the value half of a name with `typeof `, so a
// string name that holds either character is quoted, like a quoted member.
export const pathSegment = (name: string): string => (/[. ]/.test(name) ? JSON.stringify(name) : name);

export interface ApiNamespaceSymbol {
  kind: 'namespace';
  name: string;
  symbols: Record<string, ApiSymbol>;
  // The module of another package, whose exports are not listed.
  external?: true;
  // An `export *` of the module did not resolve, so names can be missing.
  openEnded?: true;
  // Files that re-export each other as namespaces are listed once per entry point. A
  // repeat has an empty map and names the path of the listing, empty for the entry itself.
  sameAs?: string[];
}

export type ApiSymbol =
  | ApiFunctionSymbol
  | ApiInterfaceSymbol
  | ApiTypeAliasSymbol
  | ApiEnumSymbol
  | ApiClassSymbol
  | ApiVariableSymbol
  | ApiNamespaceSymbol;

export interface ApiSnapshot {
  // Keyed by export subpath: the root entry is '.', subpaths follow the
  // package.json "exports" convention (e.g. './utils'). A single-entry package
  // is represented as `{ '.': { ...symbols } }`.
  entrypoints: Record<string, Record<string, ApiSymbol>>;
  reexports?: Record<string, {
    origins: Record<string, string[]>;
    missing: Array<{ pkg: string; names?: string[] }>;
  }>;
}

export const isUnresolved = (symbol?: ApiSymbol): boolean => symbol?.kind === 'variable' && !!symbol.unresolved;

// A symbol that carries no shape: an `any`-typed value or alias, or a namespace
// whose members are all themselves opaque (an empty one included — it says
// nothing about the surface either).
function isOpaque(symbol: ApiSymbol): boolean {
  switch (symbol.kind) {
    case 'variable':
    case 'type-alias':
      return symbol.type.text === 'any';
    case 'namespace':
      return Object.values(symbol.symbols).every(isOpaque);
    default:
      return false;
  }
}

// Why a snapshot cannot support a comparison, or null when it can.
//
// An empty snapshot is the dangerous case, because it diffs against another
// empty snapshot as `{"changes":[],"recommended":"patch"}` and exits 0 — byte
// for byte the output of "analyzed, nothing broke". The extraction failed and
// the gate says green. Reporting it as a hard failure is the only way `--strict`
// can mean what it claims.
export function describeUnusableSnapshot(snapshot: ApiSnapshot): string | null {
  const symbols = Object.values(snapshot.entrypoints).flatMap((syms) => Object.values(syms));
  if (symbols.length === 0) return 'no API symbols could be extracted';
  if (symbols.every(isOpaque)) return `all ${symbols.length} extracted symbol(s) are opaque (\`any\`)`;
  return null;
}
