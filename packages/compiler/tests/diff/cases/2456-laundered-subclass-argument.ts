// A static factory declaring one subclass (`fromView(view: View)`) given a sibling through `as never` (masonkit's
// `Style.fromView(this as never, …)` from its `Text`), the value kept in a field and read for what their base declares:
// JavaScript never checks the parameter, so each call goes on with the value it was given.
const isMason_ = Symbol('[[isMason]]');

class ViewBase {
  [isMason_] = false;
  parent: ViewBase | null = null;
  constructor(public name: string) {}
}

class View extends ViewBase {
  constructor(name: string) {
    super(name);
    this[isMason_] = true;
  }
  onlyView(): string {
    return 'view';
  }
}

class Text extends ViewBase {
  text = '';
}

class Style {
  private view_: View | undefined;
  static fromView(view: View): Style {
    const ret = new Style();
    ret.view_ = view;
    return ret;
  }
  get foreign(): boolean {
    return !!this.view_ && !this.view_[isMason_];
  }
  get owner(): string {
    return this.view_ ? this.view_.name + (this.view_.parent ? '<' + this.view_.parent.name : '') : 'none';
  }
}

const root = new View('root');
const label = new Text('label');
label.parent = root;
const viewStyle = Style.fromView(root);
const textStyle = Style.fromView(label as never);
console.log(viewStyle.foreign, viewStyle.owner);
console.log(textStyle.foreign, textStyle.owner);
console.log(root.onlyView(), label.text === '');
