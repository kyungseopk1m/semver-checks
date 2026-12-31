# Change Rules

Read `severity` alongside `kind`. For example, `generic-constraint-changed` can be MAJOR or MINOR. [Confidence](accuracy.md) determines which MAJOR findings fail `--strict`.

## Breaking changes (MAJOR)

| Rule | Description |
| --- | --- |
| `export-removed` | A public export was removed |
| `entrypoint-removed` | A subpath was removed or a published root lost its declared types |
| `required-param-added` | A required parameter was added to a function |
| `param-removed` | A parameter was removed |
| `param-type-changed` | A parameter's type changed, including new string literals in a callback payload field |
| `return-type-changed` | A function's return type changed |
| `property-removed` | An interface property was removed |
| `required-property-added` | A required property was added to an interface |
| `property-type-changed` | An interface property's type changed |
| `interface-property-became-required` | An optional interface property or method became required |
| `interface-property-became-readonly` | An interface property changed from mutable to readonly |
| `interface-method-removed` | An interface method was removed |
| `required-interface-method-added` | A required interface method was added |
| `interface-method-signature-changed` | An interface method's signature changed |
| `enum-member-removed` | An enum member was removed |
| `enum-member-value-changed` | An enum member's value changed |
| `class-heritage-changed` | A class gained, lost or changed its base or type arguments |
| `class-became-nominal` | A class gained its first non-public instance member |
| `class-became-abstract` | A class can no longer be constructed because it became abstract |
| `class-abstract-member-added` | Subclasses must implement an abstract member they did not have to before |
| `class-constructor-changed` | A class constructor's signature changed |
| `class-constructor-visibility-narrowed` | A class constructor's visibility was narrowed (e.g. `public` → `private`) |
| `class-method-removed` | A public class method was removed |
| `class-method-signature-changed` | A public class method's signature changed |
| `class-method-became-static` | A class method changed from instance to static |
| `class-method-became-instance` | A class method changed from static to instance |
| `class-property-removed` | A public class property was removed, or a protected member is gone for subclasses (review-only) |
| `class-property-type-changed` | A public class property's type changed |
| `class-property-became-static` | A class property changed from instance to static |
| `class-property-became-instance` | A class property changed from static to instance |
| `class-property-became-required` | An optional class property became required (review-only) |
| `required-class-property-added` | A required instance class property was added (proven when the class was structurally implementable) |
| `class-property-became-readonly` | A public class property changed from mutable to readonly |
| `generic-param-required` | A required generic parameter was added |
| `generic-param-removed` | A generic parameter was removed |
| `generic-constraint-changed` | A constraint tightened, may change literal inference or has unresolved direction |
| `generic-param-default-changed` | A generic parameter's default type changed or was removed |
| `overload-removed` | A function overload was removed |
| `interface-call-signature-changed` | An interface's call signatures changed |
| `interface-construct-signature-changed` | An interface's construct signatures changed |
| `index-signature-changed` | An interface's index signatures changed |
| `interface-heritage-changed` | An interface's `extends` clause changed |
| `type-alias-changed` | A type alias definition changed |
| `variable-type-changed` | An exported variable's type changed |

## New features (MINOR)

| Rule | Description |
| --- | --- |
| `export-added` | A new public export was added |
| `entrypoint-added` | A new public export subpath was added |
| `optional-param-added` | An optional parameter was added |
| `optional-property-added` | An optional property was added to an interface |
| `interface-method-added` | An optional interface method was added |
| `interface-property-became-optional` | A required interface property or method became optional |
| `interface-property-became-mutable` | An interface property changed from readonly to mutable |
| `enum-member-added` | An enum member was added |
| `overload-added` | A function overload was added |
| `class-constructor-visibility-widened` | A class constructor's visibility was widened (e.g. `private` → `public`) |
| `generic-param-with-default` | A generic parameter with a default was added |
| `generic-constraint-changed` | The bound widens without a detected risk to literal inference |
| `generic-param-default-added` | A default was added to an existing generic parameter |
| `class-method-added` | A public class method was added |
| `class-property-added` | An optional or static public class property was added |
| `class-property-became-optional` | A required class property became optional |
| `class-property-became-mutable` | A public class property changed from readonly to mutable |
| `param-type-widened` | A parameter's type was widened (contravariant) |
| `return-type-narrowed` | A function's return type was narrowed (covariant) |

## How the checker decides

### Generic constraints and guards

A tighter bound can reject an existing type argument. For some two-parameter functions the checker tries pairs of primitive types. A call that now fails with TS2344 proves a break. Passing the samples alone cannot prove that a bound widened.

Dropping a primitive bound can widen an inferred literal. For example, removing `extends string` below can turn `v` into a `string`. The checker flags this risk as a heuristic MAJOR.

```ts
declare function wrap<T extends string>(v: T): { v: T };
const value: "a" = wrap("a").v;
```

Widening a type guard can break the positive branch when a new union member fits none of the old alternatives. Narrowing a guard can affect the negative branch and needs review. An assertion has no negative branch.

### Parameter reads and overload selection

Callers can read a parameter type through `Parameters` or contextual typing. Widening `string` to `string | Buffer` can break those reads. Under strict null checking, this rule recognizes named imports from `node:buffer` and `buffer`, including aliases.

The checker also tracks newly optional fields in mapped types of up to 128 members, nullable rest elements and tuples that become readonly. Older snapshots without this information use the usual variance checks.

Reordering overloads can change the result of the same call. For callable interfaces and object aliases the checker tries an empty string with up to 32 combinations of string and boolean options. It checks primitive results and payloads inferred through an exported generic wrapper. An incompatible result supplies evidence for a break.

### Properties and callbacks

- A primitive property can gain an array or function through an unchanged alias. The checker follows inherited properties after substituting type arguments, up to 512 properties and 32 union members.
- Under strict null checking, adding top-level `null` to a read or removing it from a mutable write can break consumers even when a callback contains `any`.
- Removing an optional key from a typed object constant can break direct access. Adding an explicit `this` parameter can prevent a method call on that object. The receiver check covers one nested level and skips overloads and open index signatures.
- Switching between an optional method and an optional function property includes `undefined` on both members. The checker compares return types separately.
- Inside an inline object type, the checker looks past assignability for a removed optional key, a method that accepts fewer argument types and a key that became readonly. The first two are proven. It follows promises, arrays and single-signature functions up to six levels. A named type reports its own changes under its own name.
- A callback that receives fewer required arguments can break an existing handler. This check ignores `this` and skips generic and rest signatures.

### Index reads and exhaustive mappings

For matching index signatures with an unambiguous key, a new read type incompatible with the old one proves a break. Unresolved reads need review. A union alias that accepts a new primitive can also break exhaustive narrowing.

Adding a key to `{ readonly START: "START" }` can break a consumer's `Record<keyof typeof Codes, string>`. This rule requires both objects to have only required readonly keys with matching string values and the new object to retain every old key.

### Published declarations and re-exports

For automatic comparisons of two releases of the same npm package, the checker resolves the root as a NodeNext ESM consumer. If a previously typed root now resolves only to JavaScript because declarations are missing or hidden by `exports`, it reports a proven `entrypoint-removed`. Local build failures, empty declarations and worker failures remain extraction errors.

Explicit declaration paths take priority. For runtime targets the resolver reads the conditions that apply to an `import` in written order, then those of a `require`. Re-exporting a class with `export type` removes its constructor from the value exports.

A published package is read from the declarations it ships, even when the tarball also contains source. A working tree is still read from its source.

### Names, namespaces and duplicates

- A name exported as both a type and a value appears as `Foo` for the type and `typeof Foo` for the value.
- `export * as ns from "./file"` lists the exports of that file under `ns`. A namespace import of another package stays empty, and moving a file there needs review. A package that exports nothing else cannot be compared, and the comparison stops with an error.
- Properties of a callable constant appear as `fn.property`. Those that come from a dependency's types are not compared, and a property that moves to a dependency needs review.
- A string export name that holds a dot or a space is quoted in paths, as in `"a.b"`.
- When modules re-export each other as namespaces, each module is listed once per entry point. A repeat is compared with that listing.
- Declaration files that augment the package with `declare module`, such as `react/canary`, are left out of the types they extend unless the main entry point or the file that declares the type loads them. In a package without a root entry point, any entry point that leads to the type counts.
- A change to one declaration is reported once, under the first path that reaches it. Added and removed names are listed for every entry point, unless one file serves several of them. A local alias such as `export { f, f as g }` counts as a second name.
- Snapshots read back from JSON no longer record which paths share a declaration. Findings then repeat for each path. A class or interface can also need review under a namespace that does not list its base.

### Unresolved re-exports

A missing export from an unresolved dependency gets a heuristic MAJOR. A named re-export covers only the listed names. A star re-export covers names from that dependency. Local exports and removals from resolved modules keep their usual classification.

An export that is still written but whose source did not resolve gets a heuristic MAJOR, however many files it passes through. Under `export * as ns`, an unresolved star makes every missing name heuristic. So does an unresolved import for the properties of a callable constant, and an index signature that can still answer for them. A member also needs review when every function has it, such as `name`, or when its owner became a class, an object or an enum.

### Version metadata

Changes to numeric literals in a complete readonly record of `major`, `minor` and `patch` get a heuristic MAJOR. Consumers can depend on an exact literal.

### Class inheritance

A class that became abstract, or gained an abstract member, is proven when consumers could construct or extend the old class. A removed protected member needs review because many packages do not count it as public API.

Changing `extends` needs review. If the snapshots show a lost public instance member, the change fails `--strict`. For example, dropping `extends Date` removes `getTime()` unless the derived class still provides it.

When only one side resolves a bare base name, expanded defaults alone do not establish a change. Explicit type argument changes and changes between two resolved defaults still count. Older snapshots without inheritance data cannot establish that the clause changed.
