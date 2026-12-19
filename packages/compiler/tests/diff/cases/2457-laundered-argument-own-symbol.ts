// As 2450, but each class declares the symbol-keyed flag itself (masonkit's `[isMasonView_] = true` on its `View`, `Text`
// and `Scroll`), so no common base declares what the kept value is read for: it is read by key, as JavaScript reads it.
const isMason_ = Symbol('[[isMason]]');

interface Element {
  kind: string;
}
class Native implements Element {
  kind = 'native';
}
class NativeText implements Element {
  kind = 'text';
}
class ViewBase {
  parent: ViewBase | null = null;
  name = '';
}
class View extends ViewBase {
  [isMason_] = true;
  android: Native = new Native();
}
class Text extends ViewBase {
  [isMason_] = true;
  android: NativeText = new NativeText();
  text = 't';
}
class Plain extends ViewBase {}

class Style {
  private view_: View | undefined;
  static fromView(view: View): Style {
    const ret = new Style();
    ret.view_ = view;
    return ret;
  }
  get view(): View {
    return this.view_!;
  }
  get foreign(): boolean {
    return !!this.view_ && !this.view[isMason_];
  }
  get nativeKind(): string {
    const n: Element = this.view?.android ?? (null as never as Element);
    return n ? n.kind : 'none';
  }
  get parentName(): string {
    const p = this.view_ ? this.view_.parent : null;
    return p ? p.name : 'none';
  }
}

const root = new View();
root.name = 'root';
const label = new Text();
label.parent = root;
const plain = new Plain();
console.log(Style.fromView(root).foreign, Style.fromView(root).parentName);
console.log(Style.fromView(label as never).foreign, Style.fromView(label as never).parentName, Style.fromView(label as never).nativeKind, Style.fromView(root).nativeKind);
console.log(Style.fromView(plain as never).foreign, Style.fromView(plain as unknown as View).parentName);
